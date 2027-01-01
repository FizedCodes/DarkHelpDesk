import fs from "node:fs/promises";
import path from "node:path";
import { JobStore } from "../jobs.js";
import { ArchiveStore } from "../logs/archive.js";
import { formatBanner, formatLiveLine } from "../logs/format.js";
import { LiveLog } from "../logs/live.js";
import {
  cleanClixml,
  execCommand,
  openSftp,
  powershellCommand,
  sftpDownload,
  sftpReaddir,
  type SshGateway,
} from "../ssh/client.js";
import type { FriendHost, JobRecord } from "../types.js";
import { ScreenshotCache } from "./cache.js";
import {
  applyPngDimensions,
  decorateMonitorLayouts,
  inferMetadataFromFiles,
  parseCaptureMetadata,
  readPngDimensions,
  type CaptureMetadata,
} from "./layout.js";
import { CAPTURE_DIR, captureCleanupScript, captureOrchestratorScript, screenshotNamePattern, type CaptureOptions } from "./script.js";

export function startScreenshotCapture(
  host: FriendHost,
  jobs: JobStore,
  archives: ArchiveStore,
  liveLog: LiveLog,
  ssh: SshGateway,
  options: CaptureOptions = {},
  cache?: ScreenshotCache,
): { job: JobRecord; done: Promise<JobRecord> } {
  const job = jobs.create("screenshot", host);
  const done = runScreenshotCapture(job, host, jobs, archives, liveLog, ssh, options, cache);
  return { job, done };
}

async function runScreenshotCapture(
  job: JobRecord,
  host: FriendHost,
  jobs: JobStore,
  archives: ArchiveStore,
  liveLog: LiveLog,
  ssh: SshGateway,
  options: CaptureOptions,
  cache?: ScreenshotCache,
): Promise<JobRecord> {
  const session = await archives.createSession(host);
  jobs.patch(job.id, { archiveRelPath: session.rel });
  const taskName = `DarkHelpDesk-Cap-${job.id.slice(0, 8)}`;

  const emit = async (message: string) => {
    const line = formatLiveLine(host, message);
    jobs.append(job.id, line);
    await liveLog.append(line);
  };

  await liveLog.append(formatBanner("START", "SCREENSHOT", host));
  const jpeg = options.jpeg === true;
  const namePattern = screenshotNamePattern(jpeg);
  await emit(jpeg ? "Starting silent multi-monitor JPEG capture" : "Starting silent multi-monitor capture");

  let remoteCleaned = false;
  try {
    const captured = await ssh.withSsh(host, async (conn) => {
      await emit(`Connected via ${ssh.pathLabel()}`);
      try {
        const start = await execCommand(conn, powershellCommand(captureOrchestratorScript(taskName, options)), { timeoutMs: 60_000 });
        if (start.code && start.code !== 0) {
          throw new Error(cleanClixml(start.stderr).trim() || start.stdout.trim() || "Screenshot orchestrator failed");
        }
        const listed = start.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => namePattern.test(line) || line.toLowerCase() === "monitors.json");

        const sftp = await openSftp(conn);
        let remoteNames: string[] = [];
        let imageNames: string[] = [];
        try {
          remoteNames =
            listed.length > 0
              ? listed
              : (await sftpReaddir(sftp, CAPTURE_DIR)).filter((name) => namePattern.test(name) || name.toLowerCase() === "monitors.json");
          imageNames = remoteNames.filter((name) => namePattern.test(name));
          if (imageNames.length === 0) {
            throw new Error("No monitor screenshots were produced");
          }

          for (const name of remoteNames) {
            await sftpDownload(sftp, `${CAPTURE_DIR}\\${name}`, path.join(session.abs, name));
          }
        } finally {
          sftp.end();
        }

        let metadata: CaptureMetadata | null = null;
        try {
          metadata = parseCaptureMetadata(await fs.readFile(path.join(session.abs, "monitors.json"), "utf8"));
        } catch {
          metadata = inferMetadataFromFiles(imageNames);
        }
        if (!metadata) metadata = inferMetadataFromFiles(imageNames);
        const sizes: Record<string, { width: number; height: number } | null> = {};
        for (const name of imageNames) {
          if (!/\.png$/i.test(name)) continue;
          try {
            sizes[name] = readPngDimensions(await fs.readFile(path.join(session.abs, name)));
          } catch {
            sizes[name] = null;
          }
        }
        metadata = applyPngDimensions(metadata, sizes);
        metadata = {
          capturedAt: new Date().toISOString(),
          monitors: decorateMonitorLayouts(metadata.monitors),
        };
        await fs.writeFile(path.join(session.abs, "monitors.json"), `${JSON.stringify(metadata, null, 2)}\n`, "utf8");

        const saved = metadata.monitors
          .map((monitor) => monitor.file)
          .filter((name) => imageNames.includes(name))
          .map((name) => `${session.rel}/${name}`);
        for (const name of imageNames) {
          const rel = `${session.rel}/${name}`;
          if (!saved.includes(rel)) saved.push(rel);
        }
        return { saved, metadata };
      } finally {
        remoteCleaned = await execCommand(conn, powershellCommand(captureCleanupScript(taskName)), { timeoutMs: 30_000 })
          .then(() => true)
          .catch(() => false);
      }
    }, { priority: true });

    jobs.patch(job.id, { screenshots: captured.saved, result: { monitors: captured.metadata.monitors } });
    if (cache) {
      await cache.store(
        host.id,
        session.abs,
        captured.saved.map((rel) => path.basename(rel)),
        captured.metadata,
      );
    }
    await emit(`Captured ${captured.saved.length} monitor image(s)`);
    await liveLog.append(formatBanner("END", "SCREENSHOT", host));
    return jobs.finish(job.id, "succeeded")!;
  } catch (err) {
    const message = cleanClixml(err instanceof Error ? err.message : String(err)) || "Screenshot failed";
    if (!remoteCleaned) {
      await ssh
        .withSsh(host, (conn) => execCommand(conn, powershellCommand(captureCleanupScript(taskName)), { timeoutMs: 30_000, priority: true }), { priority: true })
        .catch(() => undefined);
    }
    await discardEmptySession(session.abs);
    await emit(`Screenshot failed: ${message}`);
    await liveLog.append(formatBanner("END", "SCREENSHOT", host));
    return jobs.finish(job.id, "failed", message)!;
  }
}

async function discardEmptySession(abs: string): Promise<void> {
  try {
    const names = await fs.readdir(abs);
    if (names.length === 0) await fs.rm(abs, { recursive: true, force: true });
  } catch {
    // A missing or unreadable session folder is already gone.
  }
}
