/** Session-0 DarkHelpDesk PowerShell orphans older than this are eligible. */
export const ORPHAN_REAPER_MIN_AGE_MS = 3 * 60_000;
/** At most one reap pass per host in this window. */
export const ORPHAN_REAPER_RATE_LIMIT_MS = 2 * 60_000;
export const ORPHAN_REAPER_TIMEOUT_MS = 20_000;
export const ORPHAN_REAP_MARKER = "DHD_REAPED=";

/**
 * Read-only query plus targeted Stop-Process. Matches only Session 0
 * powershell.exe older than 3 minutes whose command line carries the
 * DarkHelpDesk SSH signature, never this process, Session 1 apps, or
 * dhd-webrtc.exe. Parent Session-0 cmd.exe wrappers are stopped too.
 */
export const ORPHAN_REAPER_SCRIPT = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'SilentlyContinue'
$cutoff = (Get-Date).AddMinutes(-3)
$reaped = 0
$candidates = @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'powershell.exe'")
foreach ($proc in $candidates) {
  if ([int]$proc.ProcessId -eq $PID) { continue }
  if ([int]$proc.SessionId -ne 0) { continue }
  $created = $proc.CreationDate
  if (-not $created) { continue }
  if ($created -gt $cutoff) { continue }
  $cmd = [string]$proc.CommandLine
  if (-not $cmd) { continue }
  $encoded = ($cmd -match '-OutputFormat\\s+Text') -and ($cmd -match '-EncodedCommand')
  $stdinHang = $cmd -match 'Console\\]\\:\\:In\\.ReadToEnd'
  if (-not ($encoded -or $stdinHang)) { continue }
  if ($cmd -match 'dhd-webrtc') { continue }
  $parentId = [int]$proc.ParentProcessId
  try { Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  $reaped += 1
  if ($parentId -gt 0) {
    $parent = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $parentId"
    if ($parent -and ([string]$parent.Name -eq 'cmd.exe') -and ([int]$parent.SessionId -eq 0)) {
      $parentCmd = [string]$parent.CommandLine
      if ($parentCmd -notmatch 'dhd-webrtc') {
        try { Stop-Process -Id $parentId -Force -ErrorAction SilentlyContinue } catch {}
      }
    }
  }
}
Write-Output ("${ORPHAN_REAP_MARKER}" + $reaped)
`.trim();

export function parseReapedCount(stdout: string): number {
  const line = stdout
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.startsWith(ORPHAN_REAP_MARKER));
  if (!line) return 0;
  const value = Number.parseInt(line.slice(ORPHAN_REAP_MARKER.length), 10);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function shouldTriggerOrphanReaper(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /timed out|ECONNRESET|Channel open failure|connection closed|socket hang up|Not connected/i.test(message);
}
