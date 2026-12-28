import { hiddenPowerShellActionPs, oneShotTaskCleanupPs, oneShotTaskSettingsPs } from "../remote/hidden-task.js";

export const CAPTURE_DIR = "C:\\Windows\\Temp\\dt-cap";
export const CAPTURE_TASK = "DarkHelpDesk-Cap";

export interface CaptureOptions {
  jpeg?: boolean;
  pollMs?: number;
}

export function capturePayload(options: CaptureOptions = {}): string {
  const jpeg = options.jpeg === true;
  const saveBlock = jpeg
    ? `
  $path = Join-Path $out ("mon-" + $i + ".jpg")
  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
  $enc = [System.Drawing.Imaging.Encoder]::Quality
  $eps = New-Object System.Drawing.Imaging.EncoderParameters 1
  $eps.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter $enc, ([long]85)
  $bmp.Save($path, $codec, $eps)
`
    : `
  $path = Join-Path $out ("mon-" + $i + ".png")
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
`;
  return `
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
${saveBlock}
  $graphics.Dispose()
  $bmp.Dispose()
  $i++
}
$meta = @()
$n = 1
foreach ($screen in [System.Windows.Forms.Screen]::AllScreens) {
  $b = $screen.Bounds
  $ext = '${jpeg ? "jpg" : "png"}'
  $meta += [pscustomobject]@{
    id = "monitor-$n"
    name = [string]$screen.DeviceName
    file = ("mon-" + $n + "." + $ext)
    x = [int]$b.X
    y = [int]$b.Y
    width = [int]$b.Width
    height = [int]$b.Height
    primary = [bool]$screen.Primary
  }
  $n++
}
$json = ($meta | ConvertTo-Json -Compress -Depth 4)
[IO.File]::WriteAllText((Join-Path $out 'monitors.json'), $json, (New-Object System.Text.UTF8Encoding $false))
Set-Content -Path (Join-Path $out 'done.txt') -Value 'ok' -Encoding ASCII
`.trim();
}

export const CAPTURE_PAYLOAD = capturePayload();

export function captureOrchestratorScript(taskName: string, options: CaptureOptions = {}): string {
  const jpeg = options.jpeg === true;
  const pollMs = options.pollMs ?? (jpeg ? 250 : 400);
  const filter = jpeg ? "mon-*.jpg" : "mon-*.png";
  const payload = capturePayload({ jpeg });
  return `
$ErrorActionPreference = 'Stop'
$taskName = '${taskName}'
$out = 'C:\\Windows\\Temp\\dt-cap'
$payloadPath = Join-Path $out 'capture.ps1'
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
New-Item -ItemType Directory -Force -Path $out | Out-Null
@'
${payload}
'@ | Set-Content -Path $payloadPath -Encoding UTF8
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
${hiddenPowerShellActionPs("$out", "$payloadPath")}
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
${oneShotTaskSettingsPs(2, true)}
Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
$deadline = (Get-Date).AddSeconds(25)
do {
  Start-Sleep -Milliseconds ${pollMs}
  $done = Test-Path (Join-Path $out 'done.txt')
} while (-not $done -and (Get-Date) -lt $deadline)
if (-not $done) { throw 'Screenshot task did not finish. An interactive desktop session is required.' }
Get-ChildItem -Path $out -Filter '${filter}' | Select-Object -ExpandProperty Name
if (Test-Path (Join-Path $out 'monitors.json')) { Write-Output 'monitors.json' }
`.trim();
}

export function captureCleanupScript(taskName: string): string {
  return oneShotTaskCleanupPs(taskName, CAPTURE_DIR);
}

export function screenshotNamePattern(jpeg: boolean): RegExp {
  return jpeg ? /^mon-\d+\.jpg$/i : /^mon-\d+\.png$/i;
}
