param(
  [switch]$DryRun,
  [string]$RepoRoot = "",
  [string]$SshdConfig = "C:\ProgramData\ssh\sshd_config",
  [string]$ConnectivityPath = ""
)
$ErrorActionPreference = "Stop"
if (-not $RepoRoot) { $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path }
if (-not $ConnectivityPath) { $ConnectivityPath = Join-Path $RepoRoot "config\connectivity.json" }
$planner = Join-Path $PSScriptRoot "enrollment-setup.mjs"
$helperSrc = Join-Path $PSScriptRoot "dhd-enroll.ps1"
$helperDst = "C:\ProgramData\ssh\dhd-enroll.ps1"
$authKeys = "C:\ProgramData\ssh\dhd-enroll_authorized_keys"
$keyPath = Join-Path $RepoRoot "config\dhd-enroll-ssh"
$force = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:/ProgramData/ssh/dhd-enroll.ps1"

function Write-Plan([string]$Message) { Write-Host $Message }

Write-Plan "DHD enrollment setup"
Write-Plan ("sshd config: " + $SshdConfig)
Write-Plan "Match LocalPort 47822 stays User dhd-dc2. Adds Match LocalPort 47822 User dhd-enroll."
Write-Plan "Firewall: TCP 3845 from 192.168.5.0/24 and 10.241.0.0/16 only."
Write-Plan "connectivity.json: enrollListenerEnabled true, port 3845, binds 192.168.5.110 and 10.241.72.0."

$env:DHD_SSHD_CONFIG = $SshdConfig
$env:DHD_ENROLL_AUTHORIZED_KEYS = "C:/ProgramData/ssh/dhd-enroll_authorized_keys"
$env:DHD_ENROLL_FORCE_COMMAND = $force
$planned = (& node $planner --print-plan | Out-String)
if ($DryRun) {
  Write-Plan "Dry run. Planned sshd_config:"
  Write-Host $planned
  Write-Plan "Dry run made no changes."
  exit 0
}

if (-not (Test-Path -LiteralPath $SshdConfig)) { throw "sshd_config not found: $SshdConfig" }
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backup = "$SshdConfig.dhd-enroll-$stamp.bak"
Copy-Item -LiteralPath $SshdConfig -Destination $backup -Force
Write-Plan ("Backed up sshd_config to " + $backup)

if (-not (Get-LocalUser -Name "dhd-enroll" -ErrorAction SilentlyContinue)) {
  $password = [guid]::NewGuid().ToString() + "aA1!"
  $secure = ConvertTo-SecureString $password -AsPlainText -Force
  New-LocalUser -Name "dhd-enroll" -Password $secure -PasswordNeverExpires -UserMayNotChangePassword | Out-Null
}

if (-not (Test-Path -LiteralPath $keyPath)) {
  & ssh-keygen -t ed25519 -f $keyPath -N ([string]::Empty) -C "dhd-enroll" -q
}
$pub = (Get-Content -LiteralPath ($keyPath + ".pub") -Raw).Trim()
$authLine = "restrict,command=`"$force`" $pub"
Set-Content -LiteralPath $authKeys -Value $authLine -Encoding ascii
Copy-Item -LiteralPath $helperSrc -Destination $helperDst -Force
icacls $authKeys /inheritance:r /grant:r "SYSTEM:F" "Administrators:F" | Out-Null
icacls $helperDst /inheritance:r /grant:r "SYSTEM:F" "Administrators:F" "dhd-enroll:RX" | Out-Null
icacls $keyPath /inheritance:r /grant:r "SYSTEM:F" "Administrators:F" | Out-Null

Set-Content -LiteralPath $SshdConfig -Value $planned -Encoding ascii
& sshd -t -f $SshdConfig
if ($LASTEXITCODE -ne 0) {
  Copy-Item -LiteralPath $backup -Destination $SshdConfig -Force
  throw "sshd -t failed. Restored $backup. sshd was not restarted."
}
Restart-Service sshd
Write-Plan "sshd restarted after sshd -t succeeded."

foreach ($rule in @(
  @{ Name = "DHD enroll LAN 3845"; Remote = "192.168.5.0/24" },
  @{ Name = "DHD enroll ZeroTier 3845"; Remote = "10.241.0.0/16" }
)) {
  if (-not (Get-NetFirewallRule -DisplayName $rule.Name -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName $rule.Name -Direction Inbound -Protocol TCP -LocalPort 3845 -RemoteAddress $rule.Remote -Action Allow | Out-Null
  }
}

$env:DHD_CONNECTIVITY_PATH = $ConnectivityPath
& node $planner --enable-listener
Write-Plan "Enrollment listener enabled in connectivity.json. Restart DarkHelpDesk so it binds 3845."
Write-Plan "dashboard.json was not modified."
