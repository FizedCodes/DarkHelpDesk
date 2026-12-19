import { JobStore } from "../jobs.js";
import { formatBanner, formatLiveLine } from "../logs/format.js";
import { LiveLog } from "../logs/live.js";
import { execCommand, powershellEncoded, type SshGateway } from "../ssh/client.js";
import { routeLabel } from "../ssh/routes.js";
import type { FriendHost, JobRecord } from "../types.js";

const ACTION_DIR = "C:\\Windows\\Temp\\dt-act";

function visibleOrchestrator(taskName: string, actionScript: string): string {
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
Write-Host "Finished. This window will close in 10 seconds."
'@ | Set-Content -Path $ps1 -Encoding UTF8
@"
@echo off
title DarkHelpDesk Repair
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0action.ps1"
echo.
echo This window will close in 10 seconds.
timeout /t 10
exit
"@ | Set-Content -Path $cmd -Encoding ASCII
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/c "' + $cmd + '"')
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Output "Visible action started"
`.trim();
}

function visibleCleanup(taskName: string): string {
  return `
$ErrorActionPreference = 'Continue'
$deadline = (Get-Date).AddMinutes(15)
do {
  $task = Get-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue
  if (-not $task) { break }
  if ($task.State -ne 'Running') { break }
  Start-Sleep -Seconds 2
} while ((Get-Date) -lt $deadline)
Unregister-ScheduledTask -TaskName '${taskName}' -Confirm:$false -ErrorAction SilentlyContinue
schtasks.exe /Delete /TN '${taskName}' /F 2>$null | Out-Null
if (Test-Path '${ACTION_DIR}') {
  Remove-Item -Recurse -Force '${ACTION_DIR}' -ErrorAction SilentlyContinue
}
`.trim();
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
    await ssh.withSsh(host, async (conn, route) => {
      await emit(`Connected via ${routeLabel(route)}`);
      const started = await execCommand(conn, powershellEncoded(visibleOrchestrator(taskName, script)));
      if (started.code && started.code !== 0) {
        throw new Error(started.stderr.trim() || started.stdout.trim() || "Failed to start visible action");
      }
      await emit("Visible window launched on the remote desktop");
      const cleanup = await execCommand(conn, powershellEncoded(visibleCleanup(taskName)));
      if (cleanup.stdout.trim()) {
        await emit(cleanup.stdout.trim());
      }
    });
    await emit("Scheduled task removed");
    await liveLog.append(formatBanner("END", "ACTION", host));
    return jobs.finish(job.id, "succeeded")!;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await ssh.withSsh(host, async (conn) => {
        await execCommand(conn, powershellEncoded(visibleCleanup(taskName)));
      });
    } catch {
      // Best-effort cleanup if the first session already failed.
    }
    await emit(`Visible action failed: ${message}`);
    await liveLog.append(formatBanner("END", "ACTION", host));
    return jobs.finish(job.id, "failed", message)!;
  }
}
