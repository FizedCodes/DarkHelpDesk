# Optional status window. This is a viewer only: closing it exits this
# process and deliberately does NOT stop the service, the helper, or capture.
# Only the web UI's "Stop Snapshot Capture" stops capture.
param([string]$ConfigDir = "$env:ProgramData\DarkHelpDesk\SnapshotAgent")
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'DarkHelpDesk Snapshot Capture'
$form.Size = New-Object System.Drawing.Size(420, 160)
$label = New-Object System.Windows.Forms.Label
$label.Dock = 'Fill'
$label.TextAlign = 'MiddleCenter'
$form.Controls.Add($label)
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 2000
$timer.Add_Tick({
  $text = 'Snapshot agent: state unknown'
  $desiredPath = Join-Path $ConfigDir 'desired.json'
  if (Test-Path $desiredPath) {
    try { $d = Get-Content $desiredPath -Raw | ConvertFrom-Json; $text = "Snapshot capture desired state: $($d.desired_state) (every $($d.interval_seconds)s)`nClosing this window does not stop capture." } catch {}
  }
  $label.Text = $text
})
$timer.Start()
[void]$form.ShowDialog()
$timer.Stop()
