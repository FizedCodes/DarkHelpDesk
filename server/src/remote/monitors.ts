import { hiddenPowerShellActionPs, oneShotTaskCleanupPs, oneShotTaskSettingsPs } from "./hidden-task.js";

export interface MonitorBounds {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
  adapterVendor?: number;
  internal?: boolean;
}

export function parseMonitorBounds(output: string): MonitorBounds[] {
  const monitors: MonitorBounds[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split("|");
    if (parts.length < 6) continue;
    const [name, x, y, width, height, primary] = parts;
    const bounds = {
      id: `monitor-${monitors.length + 1}`,
      name: name || `Monitor ${monitors.length + 1}`,
      x: Number(x),
      y: Number(y),
      width: Number(width),
      height: Number(height),
      primary: primary === "1" || primary?.toLowerCase() === "true",
    };
    if (![bounds.x, bounds.y, bounds.width, bounds.height].every((value) => Number.isFinite(value))) {
      continue;
    }
    monitors.push(bounds);
  }
  return monitors.sort((a, b) => a.x - b.x || a.y - b.y);
}

export const MONITOR_QUERY_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
$i = 1
foreach ($screen in [System.Windows.Forms.Screen]::AllScreens) {
  $b = $screen.Bounds
  $primary = if ($screen.Primary) { '1' } else { '0' }
  Write-Output ("{0}|{1}|{2}|{3}|{4}|{5}" -f $screen.DeviceName, $b.X, $b.Y, $b.Width, $b.Height, $primary)
  $i++
}
`.trim();

export const MONITOR_DIR_PREFIX = "C:\\Windows\\Temp\\dt-mon";
/** @deprecated Shared folder raced concurrent queries; kept so older tests can still mention the prefix. */
export const MONITOR_DIR = MONITOR_DIR_PREFIX;

export function monitorWorkDir(taskName: string): string {
  const safe = taskName.replace(/[^A-Za-z0-9_-]/g, "") || "query";
  return `${MONITOR_DIR_PREFIX}-${safe}`;
}

export function isVirtualSession0Monitor(monitors: MonitorBounds[]): boolean {
  if (monitors.length !== 1) return false;
  const item = monitors[0]!;
  const name = item.name.toLowerCase();
  if (name.includes("windisc") || name.includes("microsoft basic display")) return true;
  return item.width === 1024 && item.height === 768 && (name.includes("disc") || name.includes("virtual"));
}

export function interactiveMonitorScript(taskName: string, workDir = monitorWorkDir(taskName)): string {
  const boundsPath = `${workDir}\\bounds.txt`;
  return `
$ErrorActionPreference = 'Stop'
$taskName = '${taskName}'
$out = '${workDir}'
$payloadPath = Join-Path $out 'monitors.ps1'
$boundsPath = Join-Path $out 'bounds.txt'
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
New-Item -ItemType Directory -Force -Path $out | Out-Null
@'
Add-Type -AssemblyName System.Windows.Forms
$lines = foreach ($screen in [System.Windows.Forms.Screen]::AllScreens) {
  $b = $screen.Bounds
  $primary = if ($screen.Primary) { '1' } else { '0' }
  "{0}|{1}|{2}|{3}|{4}|{5}" -f $screen.DeviceName, $b.X, $b.Y, $b.Width, $b.Height, $primary
}
$lines | Set-Content -Path '${boundsPath}' -Encoding ASCII
'@ | Set-Content -Path $payloadPath -Encoding UTF8
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
${hiddenPowerShellActionPs("$out", "$payloadPath")}
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
${oneShotTaskSettingsPs(1, true)}
Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
$deadline = (Get-Date).AddSeconds(12)
do {
  Start-Sleep -Milliseconds 300
  $done = Test-Path $boundsPath
} while (-not $done -and (Get-Date) -lt $deadline)
if (-not $done) { throw 'Monitor query did not finish. An interactive desktop session is required.' }
Get-Content -Path $boundsPath
`.trim();
}

export function monitorCleanupScript(taskName: string, workDir = monitorWorkDir(taskName)): string {
  return oneShotTaskCleanupPs(taskName, workDir);
}
