#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Stops and removes the DHD Connectivity Agent service, files, and keys.
#>
param(
  [switch]$Quiet
)

$ErrorActionPreference = "Stop"
$serviceName = "DHDConnectivityAgent"
$displayName = "DHD Connectivity Agent"
$installDir = Join-Path ${env:ProgramFiles} "DHD Connectivity Agent"
$dataDir = Join-Path $env:ProgramData "DarkHelpDesk\ConnectivityAgent"

function Confirm-AgentUninstall {
  if ($Quiet) { return $true }
  Add-Type -AssemblyName System.Windows.Forms
  $text = "Uninstall DHD Connectivity Agent?`n`nThis stops and deletes the service, then removes the agent binary, keys, known_hosts pin, and config. Existing ZeroTier, Tailscale, and OpenSSH server settings stay in place."
  $result = [System.Windows.Forms.MessageBox]::Show($text, $displayName, "YesNo", "Question")
  return ($result -eq [System.Windows.Forms.DialogResult]::Yes)
}

if (-not (Confirm-AgentUninstall)) {
  Write-Host "Uninstall cancelled."
  exit 0
}

Unregister-ScheduledTask -TaskName "DHD Connectivity Agent Watchdog" -Confirm:$false -ErrorAction SilentlyContinue
$svc = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($svc) {
  Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue
  sc.exe delete $serviceName | Out-Null
}

Get-Process -Name "dhd-connectivity-agent" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Get-Process -Name "ssh" -ErrorAction SilentlyContinue | Where-Object {
  try { $_.Path -like "*OpenSSH*" } catch { $false }
} | ForEach-Object {
  # Leave unrelated OpenSSH sessions alone; the service stop already ends its child tunnel.
}

if (Test-Path -LiteralPath $dataDir) {
  Remove-Item -LiteralPath $dataDir -Recurse -Force
}
if (Test-Path -LiteralPath $installDir) {
  Remove-Item -LiteralPath $installDir -Recurse -Force
}

Write-Host "DHD Connectivity Agent uninstalled."
Write-Host "Removed the service, binary, keys, known_hosts pin, and config."
