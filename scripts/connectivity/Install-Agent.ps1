#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Installs the DHD Connectivity Agent Windows service.

.DESCRIPTION
  Ensures OpenSSH client and server, copies the per-host key and config,
  pins Lab host keys, and registers the LocalSystem service
  DHD Connectivity Agent (DHDConnectivityAgent).
#>
param(
  [switch]$Quiet
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$serviceName = "DHDConnectivityAgent"
$displayName = "DHD Connectivity Agent"
$installDir = Join-Path ${env:ProgramFiles} "DHD Connectivity Agent"
$dataDir = Join-Path $env:ProgramData "DarkHelpDesk\ConnectivityAgent"

function Confirm-AgentInstall {
  if ($Quiet) { return $true }
  Add-Type -AssemblyName System.Windows.Forms
  $text = @"
Install DHD Connectivity Agent on this PC?

This installs a Windows service named DHD Connectivity Agent.
It starts at boot as LocalSystem, health-checks Tailscale and ZeroTier, and keeps a warm outbound IPv6 reverse-SSH tunnel to Lab.

The service does not restart mesh software on its own. Uninstall later with Uninstall-DHD-Connectivity-Agent.bat.
"@
  $result = [System.Windows.Forms.MessageBox]::Show($text, $displayName, "YesNo", "Question")
  return ($result -eq [System.Windows.Forms.DialogResult]::Yes)
}

if (-not (Confirm-AgentInstall)) {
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

$required = @("agent.json", "host_ed25519", "known_hosts", "dhd-connectivity-agent.exe", "Uninstall-Agent.ps1")
foreach ($name in $required) {
  $src = Join-Path $here $name
  if (-not (Test-Path -LiteralPath $src)) {
    throw "Installer bundle is missing $name"
  }
}

New-Item -ItemType Directory -Force -Path $installDir | Out-Null
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
Copy-Item -LiteralPath (Join-Path $here "dhd-connectivity-agent.exe") -Destination (Join-Path $installDir "dhd-connectivity-agent.exe") -Force
Copy-Item -LiteralPath (Join-Path $here "agent.json") -Destination (Join-Path $dataDir "agent.json") -Force
Copy-Item -LiteralPath (Join-Path $here "host_ed25519") -Destination (Join-Path $dataDir "host_ed25519") -Force
Copy-Item -LiteralPath (Join-Path $here "known_hosts") -Destination (Join-Path $dataDir "known_hosts") -Force
Copy-Item -LiteralPath (Join-Path $here "Uninstall-Agent.ps1") -Destination (Join-Path $dataDir "Uninstall-Agent.ps1") -Force
Copy-Item -LiteralPath (Join-Path $here "Uninstall-DHD-Connectivity-Agent.bat") -Destination (Join-Path $dataDir "Uninstall-DHD-Connectivity-Agent.bat") -Force -ErrorAction SilentlyContinue

icacls $dataDir /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" | Out-Null
icacls (Join-Path $dataDir "host_ed25519") /inheritance:r /grant:r "SYSTEM:F" "Administrators:F" | Out-Null

$existing = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($existing) {
  Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue
  sc.exe delete $serviceName | Out-Null
  Start-Sleep -Seconds 2
}

$binPath = Join-Path $installDir "dhd-connectivity-agent.exe"
New-Service -Name $serviceName -BinaryPathName "`"$binPath`"" -DisplayName $displayName -StartupType Automatic -Description "Keeps this PC reachable by DarkHelpDesk over the mesh and a warm IPv6 reverse SSH tunnel to Lab." | Out-Null
sc.exe config $serviceName obj= LocalSystem start= auto | Out-Null
sc.exe failure $serviceName reset= 86400 actions= restart/5000/restart/5000/restart/5000 | Out-Null
sc.exe failureflag $serviceName 1 | Out-Null
Start-Service -Name $serviceName

Write-Host "DHD Connectivity Agent installed."
Write-Host "Service name: DHDConnectivityAgent"
Write-Host "Logs: $dataDir\agent.log"
