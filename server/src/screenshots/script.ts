export const CAPTURE_DIR = "C:\\Windows\\Temp\\dt-cap";
export const CAPTURE_TASK = "DarkHelpDesk-Cap";

export const CAPTURE_PAYLOAD = `
$ErrorActionPreference = 'Stop'
$out = 'C:\\Windows\\Temp\\dt-cap'
New-Item -ItemType Directory -Force -Path $out | Out-Null
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DarkHelpDeskDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
try { [void][DarkHelpDeskDpi]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch {}
try { [void][DarkHelpDeskDpi]::SetProcessDpiAwareness(2) } catch {}
try { [void][DarkHelpDeskDpi]::SetProcessDPIAware() } catch {}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$i = 1
foreach ($screen in [System.Windows.Forms.Screen]::AllScreens) {
  $bounds = $screen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
  $graphics = [System.Drawing.Graphics]::FromImage($bmp)
  $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
  $path = Join-Path $out ("mon-" + $i + ".png")
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $graphics.Dispose()
  $bmp.Dispose()
  $i++
}
Set-Content -Path (Join-Path $out 'done.txt') -Value 'ok' -Encoding ASCII
`.trim();

export function captureOrchestratorScript(taskName: string): string {
  return `
$ErrorActionPreference = 'Stop'
$taskName = '${taskName}'
$out = 'C:\\Windows\\Temp\\dt-cap'
$payloadPath = Join-Path $out 'capture.ps1'
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
New-Item -ItemType Directory -Force -Path $out | Out-Null
@'
${CAPTURE_PAYLOAD}
'@ | Set-Content -Path $payloadPath -Encoding UTF8
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $payloadPath + '"')
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden
Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
$deadline = (Get-Date).AddSeconds(25)
do {
  Start-Sleep -Milliseconds 400
  $done = Test-Path (Join-Path $out 'done.txt')
} while (-not $done -and (Get-Date) -lt $deadline)
if (-not $done) { throw 'Screenshot task did not finish. An interactive desktop session is required.' }
Get-ChildItem -Path $out -Filter 'mon-*.png' | Select-Object -ExpandProperty Name
`.trim();
}

export function captureCleanupScript(taskName: string): string {
  return `
$ErrorActionPreference = 'Continue'
Unregister-ScheduledTask -TaskName '${taskName}' -Confirm:$false -ErrorAction SilentlyContinue
schtasks.exe /Delete /TN '${taskName}' /F 2>$null | Out-Null
if (Test-Path 'C:\\Windows\\Temp\\dt-cap') {
  Remove-Item -Recurse -Force 'C:\\Windows\\Temp\\dt-cap' -ErrorAction SilentlyContinue
}
`.trim();
}
