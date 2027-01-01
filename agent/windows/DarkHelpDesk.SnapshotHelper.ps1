# Per-user helper: captures the interactive desktop for VNC Backup (periodic snapshot capture).
# Runs in the logged-on user's session (a Session-0 service cannot do this).
# Images live only in memory: resized to <=1280px wide, JPEG quality 67,
# uploaded one at a time (no overlap), and skipped when unchanged.
param([string]$ConfigDir = "$env:ProgramData\DarkHelpDesk\SnapshotAgent")
$ErrorActionPreference = 'Stop'
# Windows 10 (PS 5.1 / .NET Framework) may default below TLS 1.2; Windows 11
# already negotiates it. Pin TLS 1.2 so HTTPS uploads work the same on both.
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$config = Get-Content (Join-Path $ConfigDir 'agent.json') -Raw | ConvertFrom-Json
$desiredPath = Join-Path $ConfigDir 'desired.json'
$helperStatePath = Join-Path $ConfigDir 'helper-state.json'
$sequencePath = Join-Path $ConfigDir 'sequence.txt'
$headers = @{ Authorization = "Bearer $($config.token)" }
$base = "$($config.serverBaseUrl.TrimEnd('/'))/api/agent/devices/$($config.deviceId)"
$sequence = 0
if (Test-Path $sequencePath) { $sequence = [int](Get-Content $sequencePath -Raw) }
$lastHash = ''
$appliedJob = ''

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
# Without DPI awareness, Windows virtualizes screen coordinates on scaled
# (125%/150%) displays, which are common on Windows 10 and 11 laptops.
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class SnapshotDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
try { [void][SnapshotDpi]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch {}
try { [void][SnapshotDpi]::SetProcessDpiAwareness(2) } catch {}
try { [void][SnapshotDpi]::SetProcessDPIAware() } catch {}

function Write-HelperState([string]$State, [string]$JobId) {
  $json = @{ applied_state = $State; capture_job_id = $JobId; sequence = $sequence; pid = $PID; at = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json
  [IO.File]::WriteAllText($helperStatePath, $json, (New-Object System.Text.UTF8Encoding $false))
}

function Get-DesktopJpeg {
  $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
  try {
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    try { $gfx.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size) } finally { $gfx.Dispose() }
    $scale = [Math]::Min(1.0, 1280.0 / $bmp.Width)
    $w = [Math]::Max(1, [int]($bmp.Width * $scale)); $h = [Math]::Max(1, [int]($bmp.Height * $scale))
    $small = New-Object System.Drawing.Bitmap $w, $h
    try {
      $g2 = [System.Drawing.Graphics]::FromImage($small)
      try { $g2.DrawImage($bmp, 0, 0, $w, $h) } finally { $g2.Dispose() }
      $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object MimeType -eq 'image/jpeg' | Select-Object -First 1
      $eps = New-Object System.Drawing.Imaging.EncoderParameters 1
      $eps.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]67)
      $stream = New-Object System.IO.MemoryStream
      try { $small.Save($stream, $codec, $eps); return ,$stream.ToArray() } finally { $stream.Dispose() }
    } finally { $small.Dispose() }
  } finally { $bmp.Dispose() }
}

while ($true) {
  try {
    if (-not (Test-Path $desiredPath)) { Start-Sleep -Seconds 2; continue }
    $desired = Get-Content $desiredPath -Raw | ConvertFrom-Json
    if ($desired.desired_state -ne 'running') {
      if ($appliedJob -ne "$($desired.capture_job_id):stopped") {
        Write-HelperState 'stopped' $desired.capture_job_id
        $appliedJob = "$($desired.capture_job_id):stopped"; $lastHash = ''
      }
      Invoke-RestMethod -Method Post -Uri "$base/heartbeat" -Headers $headers -ContentType 'application/json' -Body '{}' | Out-Null
      Start-Sleep -Seconds 3
      continue
    }
    if ($appliedJob -ne "$($desired.capture_job_id):running") {
      $sequence = 0; $lastHash = ''
      Write-HelperState 'running' $desired.capture_job_id
      $appliedJob = "$($desired.capture_job_id):running"
    }
    $started = Get-Date
    # Sequential capture+upload: the next frame cannot start while this upload runs.
    $jpeg = Get-DesktopJpeg
    $sha = New-Object System.Security.Cryptography.SHA256Managed
    try { $hash = [BitConverter]::ToString($sha.ComputeHash($jpeg)).Replace('-', '') } finally { $sha.Dispose() }
    if ($hash -ne $lastHash) {
      $lastHash = $hash; $sequence++
      Set-Content -Path $sequencePath -Value $sequence -Encoding ASCII
      $uploadHeaders = @{ Authorization = "Bearer $($config.token)"; 'x-capture-job-id' = "$($desired.capture_job_id)"; 'x-captured-at' = (Get-Date).ToUniversalTime().ToString('o'); 'x-sequence' = "$sequence" }
      Invoke-RestMethod -Method Post -Uri "$base/snapshots" -Headers $uploadHeaders -ContentType 'image/jpeg' -Body $jpeg | Out-Null
      Write-HelperState 'running' $desired.capture_job_id
    } else {
      Invoke-RestMethod -Method Post -Uri "$base/heartbeat" -Headers $headers -ContentType 'application/json' -Body '{}' | Out-Null
    }
    $elapsed = ((Get-Date) - $started).TotalSeconds
    $wait = [Math]::Max(0, [double]$desired.interval_seconds - $elapsed)
    if ($wait -gt 0) { Start-Sleep -Seconds $wait }
  } catch {
    Write-HelperState 'error' $appliedJob
    Start-Sleep -Seconds 3
  }
}
