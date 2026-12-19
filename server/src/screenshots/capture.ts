import path from "node:path";
import { JobStore } from "../jobs.js";
import { ArchiveStore } from "../logs/archive.js";
import { formatBanner, formatLiveLine } from "../logs/format.js";
import { LiveLog } from "../logs/live.js";
import {
  execCommand,
  openSftp,
  powershellCommand,
  sftpDownload,
  sftpReaddir,
  type SshGateway,
} from "../ssh/client.js";
import { routeLabel } from "../ssh/routes.js";
import type { FriendHost, JobRecord } from "../types.js";
import { CAPTURE_DIR, captureCleanupScript, captureOrchestratorScript, screenshotNamePattern, type CaptureOptions } from "./script.js";

export function startScreenshotCapture(
  host: FriendHost,
  jobs: JobStore,
  archives: ArchiveStore,
  liveLog: LiveLog,
  ssh: SshGateway,
  options: CaptureOptions = {},
): { job: JobRecord; done: Promise<JobRecord> } {
  const job = jobs.create("screenshot", host);
  const done = runScreenshotCapture(job, host, jobs, archives, liveLog, ssh, options);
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
    const files = await ssh.withSsh(host, async (conn, route) => {
      await emit(`Connected via ${routeLabel(route)}`);
      try {
        const start = await execCommand(conn, powershellCommand(captureOrchestratorScript(taskName, options)), { timeoutMs: 60_000 });
        if (start.code && start.code !== 0) {
          throw new Error(start.stderr.trim() || start.stdout.trim() || "Screenshot orchestrator failed");
        }
        const listed = start.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => namePattern.test(line));

        const sftp = await openSftp(conn);
        const remoteNames = listed.length > 0 ? listed : (await sftpReaddir(sftp, CAPTURE_DIR)).filter((name) => namePattern.test(name));
        remoteNames.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        if (remoteNames.length === 0) {
          throw new Error("No monitor screenshots were produced");
        }

        const saved: string[] = [];
        for (const name of remoteNames) {
          const local = path.join(session.abs, name);
          await sftpDownload(sftp, `${CAPTURE_DIR}\\${name}`, local);
          saved.push(`${session.rel}/${name}`);
        }
        return saved;
      } finally {
        remoteCleaned = await execCommand(conn, powershellCommand(captureCleanupScript(taskName)), { timeoutMs: 30_000 })
          .then(() => true)
          .catch(() => false);
      }
    });

    jobs.patch(job.id, { screenshots: files });
    await emit(`Captured ${files.length} monitor image(s)`);
    await liveLog.append(formatBanner("END", "SCREENSHOT", host));
    return jobs.finish(job.id, "succeeded")!;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!remoteCleaned) {
      await ssh
        .withSsh(host, (conn) => execCommand(conn, powershellCommand(captureCleanupScript(taskName)), { timeoutMs: 30_000 }))
        .catch(() => undefined);
    }
    await emit(`Screenshot failed: ${message}`);
    await liveLog.append(formatBanner("END", "SCREENSHOT", host));
    return jobs.finish(job.id, "failed", message)!;
  }
}
