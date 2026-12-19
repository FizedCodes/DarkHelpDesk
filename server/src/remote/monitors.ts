export interface MonitorBounds {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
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
  return monitors;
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

export const MONITOR_DIR = "C:\\Windows\\Temp\\dt-mon";

export function interactiveMonitorScript(taskName: string): string {
  return `
$ErrorActionPreference = 'Stop'
$taskName = '${taskName}'
$out = '${MONITOR_DIR}'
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
$lines | Set-Content -Path 'C:\\Windows\\Temp\\dt-mon\\bounds.txt' -Encoding ASCII
'@ | Set-Content -Path $payloadPath -Encoding UTF8
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $payloadPath + '"')
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden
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

export function monitorCleanupScript(taskName: string): string {
  return `
$ErrorActionPreference = 'Continue'
Unregister-ScheduledTask -TaskName '${taskName}' -Confirm:$false -ErrorAction SilentlyContinue
schtasks.exe /Delete /TN '${taskName}' /F 2>$null | Out-Null
if (Test-Path '${MONITOR_DIR}') { Remove-Item -Recurse -Force '${MONITOR_DIR}' -ErrorAction SilentlyContinue }
`.trim();
}
