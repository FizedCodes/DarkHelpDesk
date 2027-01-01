#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Installs DarkHelpDesk Companion (DC2) as a visible Scheduled Task.

.DESCRIPTION
  Ensures OpenSSH client and server, copies the per-host key and config, pins Lab's
  host key, and registers the task 'DarkHelpDesk Companion (DC2)'.
  Does not change existing ZeroTier firewall rules or Lab inbound SSH keys.
#>
param(
  [switch]$Quiet
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$taskName = "DarkHelpDesk Companion (DC2)"
$root = Join-Path $env:ProgramData "DarkHelpDesk-DC2"

function Confirm-Dc2Install {
  if ($Quiet) { return $true }
  $text = @"
Install DarkHelpDesk Companion (DC2) on this PC?

This registers a visible Scheduled Task named DarkHelpDesk Companion (DC2).
It starts at boot, checks Lab every 2 minutes, and opens an outbound OpenSSH reverse tunnel only if Tailscale and ZeroTier cannot reach Lab.

The task stays visible in Task Scheduler. Uninstall later with Uninstall-DarkHelpDesk-Companion-DC2.bat.
"@
  $result = [System.Windows.Forms.MessageBox]::Show($text, "DarkHelpDesk Companion (DC2)", "YesNo", "Question")
  return ($result -eq [System.Windows.Forms.DialogResult]::Yes)
}

Add-Type -AssemblyName System.Windows.Forms
if (-not (Confirm-Dc2Install)) {
  Write-Host "Install cancelled."
  exit 0
}

function Ensure-OpenSshCapability {
  param([string]$Name)
  $cap = Get-WindowsCapability -Online | Where-Object { $_.Name -like "$Name*" } | Select-Object -First 1
  if (-not $cap) {
    Write-Host "Windows capability $Name was not found. Install OpenSSH manually if ssh.exe is missing."
    return
  }
  if ($cap.State -ne "Installed") {
    Write-Host "Installing $Name"
    Add-WindowsCapability -Online -Name $cap.Name | Out-Null
  }
}

Ensure-OpenSshCapability -Name "OpenSSH.Client"
Ensure-OpenSshCapability -Name "OpenSSH.Server"

$sshd = Get-Service -Name sshd -ErrorAction SilentlyContinue
if ($sshd) {
  if ($sshd.StartType -eq "Disabled") {
    Set-Service -Name sshd -StartupType Automatic
  }
  if ($sshd.Status -ne "Running") {
    Start-Service sshd
  }
}

$required = @("dc2.json", "dc2_ed25519", "known_hosts", "DC2-Watch.ps1", "DC2-WatchCore.ps1", "DC2-Uninstall.ps1")
foreach ($name in $required) {
  $src = Join-Path $here $name
  if (-not (Test-Path -LiteralPath $src)) {
    throw "Installer bundle is missing $name"
  }
}

New-Item -ItemType Directory -Force -Path $root | Out-Null
Copy-Item -LiteralPath (Join-Path $here "dc2.json") -Destination (Join-Path $root "dc2.json") -Force
Copy-Item -LiteralPath (Join-Path $here "dc2_ed25519") -Destination (Join-Path $root "dc2_ed25519") -Force
Copy-Item -LiteralPath (Join-Path $here "known_hosts") -Destination (Join-Path $root "known_hosts") -Force
Copy-Item -LiteralPath (Join-Path $here "DC2-Watch.ps1") -Destination (Join-Path $root "DC2-Watch.ps1") -Force
Copy-Item -LiteralPath (Join-Path $here "DC2-WatchCore.ps1") -Destination (Join-Path $root "DC2-WatchCore.ps1") -Force
Copy-Item -LiteralPath (Join-Path $here "DC2-Uninstall.ps1") -Destination (Join-Path $root "DC2-Uninstall.ps1") -Force
if (Test-Path -LiteralPath (Join-Path $here "dc2_ed25519.pub")) {
  Copy-Item -LiteralPath (Join-Path $here "dc2_ed25519.pub") -Destination (Join-Path $root "dc2_ed25519.pub") -Force
}

$keyPath = Join-Path $root "dc2_ed25519"
icacls $keyPath /inheritance:r | Out-Null
icacls $keyPath /grant:r "SYSTEM:(R)" "Administrators:(R)" | Out-Null

$watch = Join-Path $root "DC2-Watch.ps1"
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$watch`""
$boot = New-ScheduledTaskTrigger -AtStartup
$repeat = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration (New-TimeSpan -Days 3650)
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($boot, $repeat) -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName

Write-Host "DarkHelpDesk Companion (DC2) installed."
Write-Host "Scheduled task: $taskName"
Write-Host "Config and keys: $root"
Write-Host "Logs: $env:TEMP\DarkHelpDesk-DC2\dc2.log"
