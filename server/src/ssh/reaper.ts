/** Session-0 DarkHelpDesk PowerShell orphans older than this are eligible. */
export const ORPHAN_REAPER_MIN_AGE_MS = 3 * 60_000;
/** Periodic reap while a host stays connected. */
export const ORPHAN_REAPER_INTERVAL_MS = 2 * 60_000;
/** At most one reap pass per host in this window. */
export const ORPHAN_REAPER_RATE_LIMIT_MS = 2 * 60_000;
export const ORPHAN_REAPER_TIMEOUT_MS = 20_000;
export const ORPHAN_REAP_MARKER = "DHD_REAPED=";
export const ORPHAN_OWNED_MARKER = "DHD_OWNED=";
export const ORPHAN_OLD_MARKER = "DHD_OLD=";
export const DHD_SCRIPT_DIR_NAME = "dhd";
export const DHD_STALE_SCRIPT_MS = 10 * 60_000;
export const DHD_LEAK_PROCESS_LIMIT = 8;

/**
 * Read-only query plus targeted Stop-Process. Matches only Session 0
 * powershell.exe older than 3 minutes whose command line carries the
 * DarkHelpDesk SSH signature or DHD- run marker, never this process,
 * Session 1 apps, dhd-webrtc.exe, or tvnserver. Parent Session-0 cmd.exe
 * wrappers are stopped too. Also deletes stale %TEMP%\dhd\*.ps1 files.
 */
export const ORPHAN_REAPER_SCRIPT = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'SilentlyContinue'
$cutoff = (Get-Date).AddMinutes(-3)
$stale = (Get-Date).AddMinutes(-10)
$reaped = 0
$owned = 0
$old = 0
$candidates = @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'powershell.exe'" -OperationTimeoutSec 5)
foreach ($proc in $candidates) {
  if ([int]$proc.ProcessId -eq $PID) { continue }
  if ([int]$proc.SessionId -ne 0) { continue }
  $cmd = [string]$proc.CommandLine
  if (-not $cmd) { continue }
  if ($cmd -match 'dhd-webrtc') { continue }
  if ($cmd -match 'tvnserver') { continue }
  $encoded = ($cmd -match '-OutputFormat\\s+Text') -and ($cmd -match '-EncodedCommand')
  $fileRun = ($cmd -match '-File') -and ($cmd -match 'DHD-')
  $marker = $cmd -match 'DHD-[A-Za-z0-9-]+'
  if (-not ($encoded -or $fileRun -or $marker)) { continue }
  $owned += 1
  $created = $proc.CreationDate
  if ($created -and $created -le $cutoff) { $old += 1 }
  if (-not $created) { continue }
  if ($created -gt $cutoff) { continue }
  $parentId = [int]$proc.ParentProcessId
  try { Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  $reaped += 1
  if ($parentId -gt 0) {
    $parent = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $parentId" -OperationTimeoutSec 5
    if ($parent -and ([string]$parent.Name -eq 'cmd.exe') -and ([int]$parent.SessionId -eq 0)) {
      $parentCmd = [string]$parent.CommandLine
      if ($parentCmd -notmatch 'dhd-webrtc' -and $parentCmd -notmatch 'tvnserver') {
        try { Stop-Process -Id $parentId -Force -ErrorAction SilentlyContinue } catch {}
      }
    }
  }
}
try {
  $dir = Join-Path ([IO.Path]::GetTempPath()) '${DHD_SCRIPT_DIR_NAME}'
  if (Test-Path -LiteralPath $dir) {
    Get-ChildItem -LiteralPath $dir -Filter 'DHD-*.ps1' -ErrorAction SilentlyContinue | ForEach-Object {
      if ($_.LastWriteTime -lt $stale) {
        Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
      }
    }
  }
} catch {}
Write-Output ("${ORPHAN_REAP_MARKER}" + $reaped)
Write-Output ("${ORPHAN_OWNED_MARKER}" + $owned)
Write-Output ("${ORPHAN_OLD_MARKER}" + $old)
`.trim();

export function parseMarkerCount(stdout: string, marker: string): number {
  const line = stdout
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.startsWith(marker));
  if (!line) return 0;
  const value = Number.parseInt(line.slice(marker.length), 10);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function parseReapedCount(stdout: string): number {
  return parseMarkerCount(stdout, ORPHAN_REAP_MARKER);
}

export function parseOwnedCount(stdout: string): number {
  return parseMarkerCount(stdout, ORPHAN_OWNED_MARKER);
}

export function parseOldCount(stdout: string): number {
  return parseMarkerCount(stdout, ORPHAN_OLD_MARKER);
}

export function leakWarningNeeded(owned: number, old: number): boolean {
  return owned > DHD_LEAK_PROCESS_LIMIT || old > 0;
}

export function shouldTriggerOrphanReaper(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /timed out|ECONNRESET|Channel open failure|connection closed|socket hang up|Not connected/i.test(message);
}

export function killRemoteRunScript(runId: string): string {
  const safe = runId.replace(/[^A-Za-z0-9-]/g, "");
  return `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'SilentlyContinue'
$marker = '${safe}'
$killed = 0
  $all = @(Get-CimInstance -ClassName Win32_Process -OperationTimeoutSec 5)
  $matched = @($all | Where-Object { ([string]$_.CommandLine) -match [regex]::Escape($marker) })
  $ids = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($proc in $matched) { [void]$ids.Add([int]$proc.ProcessId) }
  foreach ($proc in $all) {
    if ($ids.Contains([int]$proc.ParentProcessId)) { [void]$ids.Add([int]$proc.ProcessId) }
  }
  foreach ($proc in $all) {
    if (-not $ids.Contains([int]$proc.ProcessId)) { continue }
    if ([int]$proc.ProcessId -eq $PID) { continue }
    if ([int]$proc.SessionId -eq 1) { continue }
    $name = [string]$proc.Name
    if ($name -match 'dhd-webrtc' -or $name -match 'tvnserver') { continue }
    try { Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
    $killed += 1
  }
Write-Output ("DHD_KILLED=" + $killed)
`.trim();
}
