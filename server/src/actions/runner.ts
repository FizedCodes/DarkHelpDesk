import { JobStore } from "../jobs.js";
import { formatBanner, formatLiveLine } from "../logs/format.js";
import { LiveLog } from "../logs/live.js";
import { execCommand, execStream, powershellCommand, powershellWatchdogMs, type SshGateway } from "../ssh/client.js";
import type { FriendHost, JobRecord } from "../types.js";
import { oneShotTaskCleanupPs, oneShotTaskSettingsPs } from "../remote/hidden-task.js";

export const ACTION_DIR = "C:\\Windows\\Temp\\dt-act";
export const ACTION_TIME_LIMIT_MINUTES = 60;
export const ACTION_CLOSE_DELAY_SECONDS = 10;
const CLEANUP_TIMEOUT_MS = (ACTION_TIME_LIMIT_MINUTES + 3) * 60_000;

export function visibleOrchestrator(taskName: string, actionScript: string): string {
  if (actionScript.split(/\r?\n/).some((line) => line.trim() === "'@")) {
    throw Object.assign(new Error("Action script contains an unsupported here-string terminator"), { status: 400 });
  }
  return `
$ErrorActionPreference = 'Stop'
$taskName = '${taskName}'
$dir = '${ACTION_DIR}'
if (Test-Path $dir) { Remove-Item -Recurse -Force $dir }
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$ps1 = Join-Path $dir 'action.ps1'
$cmd = Join-Path $dir 'run.cmd'
@'
$ErrorActionPreference = 'Continue'
Write-Host "DarkHelpDesk visible action"
Write-Host "==========================="
${actionScript}
Write-Host ""
Write-Host "Finished."
'@ | Set-Content -Path $ps1 -Encoding UTF8
@"
@echo off
title DarkHelpDesk Repair
echo started> "%~dp0started.txt"
powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Normal -File "%~dp0action.ps1"
echo.
echo This window will close in ${ACTION_CLOSE_DELAY_SECONDS} seconds.
echo done> "%~dp0done.txt"
timeout /t ${ACTION_CLOSE_DELAY_SECONDS} /nobreak
exit
"@ | Set-Content -Path $cmd -Encoding ASCII
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/c "' + $cmd + '"')
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
${oneShotTaskSettingsPs(ACTION_TIME_LIMIT_MINUTES, false)}
Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Output "Visible action started"
`.trim();
}

/**
 * Waits for the visible window to actually start (Start-ScheduledTask returns
 * before the task is Running), then for it to finish and auto-close, and only
 * then deletes the one-shot task and its folder.
 */
export function visibleCleanup(taskName: string): string {
  return `
$ErrorActionPreference = 'Continue'
$started = Join-Path '${ACTION_DIR}' 'started.txt'
$done = Join-Path '${ACTION_DIR}' 'done.txt'
$startDeadline = (Get-Date).AddSeconds(45)
do {
  $task = Get-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue
  if (-not $task) { break }
  if ((Test-Path $started) -or $task.State -eq 'Running') { break }
  Start-Sleep -Milliseconds 500
} while ((Get-Date) -lt $startDeadline)
if (-not (Test-Path $started)) { Write-Output 'Visible window never started (is the friend logged on to the desktop?)' }
$deadline = (Get-Date).AddMinutes(${ACTION_TIME_LIMIT_MINUTES})
do {
  $task = Get-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue
  if (-not $task) { break }
  if ($task.State -ne 'Running' -and $task.State -ne 'Queued') { break }
  Start-Sleep -Seconds 2
} while ((Get-Date) -lt $deadline)
if (Test-Path $done) {
  $closeDeadline = (Get-Date).AddSeconds(${ACTION_CLOSE_DELAY_SECONDS + 10})
  while (((Get-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue).State -eq 'Running') -and (Get-Date) -lt $closeDeadline) {
    Start-Sleep -Seconds 1
  }
}
${oneShotTaskCleanupPs(taskName, ACTION_DIR)}
`.trim();
}

export const SILENT_ACTION_TIMEOUT_MS = 15 * 60_000;

export function silentActionScript(actionScript: string): string {
  if (actionScript.split(/\r?\n/).some((line) => line.trim() === "'@")) {
    throw Object.assign(new Error("Action script contains an unsupported here-string terminator"), { status: 400 });
  }
  return `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Continue'
Write-Output "DarkHelpDesk silent action"
Write-Output "=========================="
${actionScript}
Write-Output ""
Write-Output "Finished."
`.trim();
}

export function isClixmlNoise(line: string): boolean {
  const text = line.replace(/^stderr:\s*/i, "").trim();
  if (!text) return false;
  if (text.includes("#< CLIXML")) return true;
  if (/<Objs\s+Version=/i.test(text)) return true;
  if (/^<\/?Objs[\s>]/i.test(text)) return true;
  if (/^<\/?Obj[\s>]/i.test(text)) return true;
  if (text.includes("<Obj S=") || text.includes("<TNRef ") || text.includes("<MS ")) return true;
  return false;
}

export function startRepairAction(
  host: FriendHost,
  title: string,
  script: string,
  jobs: JobStore,
  liveLog: LiveLog,
  ssh: SshGateway,
  silent: boolean,
): { job: JobRecord; done: Promise<JobRecord> } {
  if (silent) return startSilentAction(host, title, script, jobs, liveLog, ssh);
  return startVisibleAction(host, title, script, jobs, liveLog, ssh);
}

export function startSilentAction(
  host: FriendHost,
  title: string,
  script: string,
  jobs: JobStore,
  liveLog: LiveLog,
  ssh: SshGateway,
): { job: JobRecord; done: Promise<JobRecord> } {
  if (script.length > 32_000) {
    throw Object.assign(new Error("Action script is too long"), { status: 400 });
  }
  const job = jobs.create("action", host);
  const done = runSilentAction(job, host, title, script, jobs, liveLog, ssh);
  return { job, done };
}

async function runSilentAction(
  job: JobRecord,
  host: FriendHost,
  title: string,
  script: string,
  jobs: JobStore,
  liveLog: LiveLog,
  ssh: SshGateway,
): Promise<JobRecord> {
  const emit = async (message: string) => {
    const line = formatLiveLine(host, message);
    jobs.append(job.id, line);
    await liveLog.append(line);
  };

  await liveLog.append(formatBanner("START", "ACTION", host));
  await emit(`Launching silent action: ${title}`);

  try {
    await ssh.withSsh(host, async (conn) => {
      await emit(`Connected via ${ssh.pathLabel()}`);
      await emit("Running in Session 0 over SSH with no desktop window");
      const command = powershellCommand(silentActionScript(script), { watchdogMs: powershellWatchdogMs(SILENT_ACTION_TIMEOUT_MS) });
      const result = await execStream(
        conn,
        command,
        (line, stream) => {
          if (isClixmlNoise(line)) return;
          const text = stream === "stderr" ? `stderr: ${line}` : line;
          if (isClixmlNoise(text)) return;
          const formatted = formatLiveLine(host, text);
          jobs.append(job.id, formatted);
          void liveLog.append(formatted);
        },
        { timeoutMs: SILENT_ACTION_TIMEOUT_MS, priority: true },
      );
      if (result.code && result.code !== 0) {
        throw new Error(`Silent action exited with code ${result.code}`);
      }
    }, { priority: true });
    await emit("Silent action finished");
    await liveLog.append(formatBanner("END", "ACTION", host));
    return jobs.finish(job.id, "succeeded")!;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await emit(`Silent action failed: ${message}`);
    await liveLog.append(formatBanner("END", "ACTION", host));
    return jobs.finish(job.id, "failed", message)!;
  }
}

export function startVisibleAction(
  host: FriendHost,
  title: string,
  script: string,
  jobs: JobStore,
  liveLog: LiveLog,
  ssh: SshGateway,
): { job: JobRecord; done: Promise<JobRecord> } {
  if (script.length > 32_000) {
    throw Object.assign(new Error("Action script is too long"), { status: 400 });
  }
  const job = jobs.create("action", host);
  const done = runVisibleAction(job, host, title, script, jobs, liveLog, ssh);
  return { job, done };
}

async function runVisibleAction(
  job: JobRecord,
  host: FriendHost,
  title: string,
  script: string,
  jobs: JobStore,
  liveLog: LiveLog,
  ssh: SshGateway,
): Promise<JobRecord> {
  const taskName = `DarkHelpDesk-Act-${job.id.slice(0, 8)}`;

  const emit = async (message: string) => {
    const line = formatLiveLine(host, message);
    jobs.append(job.id, line);
    await liveLog.append(line);
  };

  await liveLog.append(formatBanner("START", "ACTION", host));
  await emit(`Launching visible action: ${title}`);

  try {
    await ssh.withSsh(host, async (conn) => {
      await emit(`Connected via ${ssh.pathLabel()}`);
      const started = await execCommand(conn, powershellCommand(visibleOrchestrator(taskName, script)), { timeoutMs: 60_000 });
      if (started.code && started.code !== 0) {
        throw new Error(started.stderr.trim() || started.stdout.trim() || "Failed to start visible action");
      }
      await emit("Visible window launched on the remote desktop");
      const cleanup = await execCommand(conn, powershellCommand(visibleCleanup(taskName), { watchdogMs: powershellWatchdogMs(CLEANUP_TIMEOUT_MS) }), { timeoutMs: CLEANUP_TIMEOUT_MS, priority: true });
      if (cleanup.stdout.trim()) {
        await emit(cleanup.stdout.trim());
      }
    }, { priority: true });
    await emit("Scheduled task removed");
    await liveLog.append(formatBanner("END", "ACTION", host));
    return jobs.finish(job.id, "succeeded")!;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await ssh.withSsh(host, async (conn) => {
        await execCommand(conn, powershellCommand(visibleCleanup(taskName), { watchdogMs: powershellWatchdogMs(CLEANUP_TIMEOUT_MS) }), { timeoutMs: CLEANUP_TIMEOUT_MS, priority: true });
      }, { priority: true });
    } catch {
      // Best-effort cleanup if the first session already failed.
    }
    await emit(`Visible action failed: ${message}`);
    await liveLog.append(formatBanner("END", "ACTION", host));
    return jobs.finish(job.id, "failed", message)!;
  }
}
