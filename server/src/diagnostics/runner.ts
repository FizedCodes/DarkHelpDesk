import { DIAGNOSTIC_SCRIPT } from "./script.js";
import { JobStore } from "../jobs.js";
import { ArchiveStore, buildDiagnosis } from "../logs/archive.js";
import { formatBanner, formatLiveLine } from "../logs/format.js";
import { LiveLog } from "../logs/live.js";
import { powershellCommand, type SshGateway } from "../ssh/client.js";
import { execStream } from "../ssh/client.js";
import type { FriendHost, JobRecord } from "../types.js";

export function startSilentScan(
  host: FriendHost,
  jobs: JobStore,
  archives: ArchiveStore,
  liveLog: LiveLog,
  ssh: SshGateway,
): { job: JobRecord; done: Promise<JobRecord> } {
  const job = jobs.create("scan", host);
  const done = runSilentScan(job, host, jobs, archives, liveLog, ssh);
  return { job, done };
}

async function runSilentScan(
  job: JobRecord,
  host: FriendHost,
  jobs: JobStore,
  archives: ArchiveStore,
  liveLog: LiveLog,
  ssh: SshGateway,
): Promise<JobRecord> {
  const startedAt = new Date();
  const session = await archives.createSession(host);
  jobs.patch(job.id, { archiveRelPath: session.rel });

  const emit = async (message: string) => {
    const line = formatLiveLine(host, message);
    jobs.append(job.id, line);
    await liveLog.append(line);
  };

  await liveLog.append(formatBanner("START", "SCAN", host, startedAt));
  await emit("Starting silent read-only diagnostic suite");

  const collected: string[] = [];

  try {
    await ssh.withSsh(host, async (conn) => {
      await emit(`Connected via ${ssh.pathLabel()}`);
      const command = powershellCommand(DIAGNOSTIC_SCRIPT, { watchdogMs: 310_000 });
      await execStream(conn, command, (line, stream) => {
        const text = stream === "stderr" ? `stderr: ${line}` : line;
        collected.push(text);
        const formatted = formatLiveLine(host, text);
        jobs.append(job.id, formatted);
        void liveLog.append(formatted);
      }, { timeoutMs: 5 * 60_000, priority: true });
    }, { priority: true });

    const scanText = collected.join("\n");
    await archives.writeSessionFile(session.abs, "verbose-scan.log", `${scanText}\n`);
    await archives.writeSessionFile(session.abs, "diagnosis.md", buildDiagnosis(host, scanText, startedAt));
    await emit(`Archive saved to ${session.rel}`);
    await liveLog.append(formatBanner("END", "SCAN", host));
    return jobs.finish(job.id, "succeeded")!;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await emit(`Scan failed: ${message}`);
    if (collected.length > 0) {
      await archives.writeSessionFile(session.abs, "verbose-scan.log", `${collected.join("\n")}\n`);
    }
    await liveLog.append(formatBanner("END", "SCAN", host));
    return jobs.finish(job.id, "failed", message)!;
  }
}
