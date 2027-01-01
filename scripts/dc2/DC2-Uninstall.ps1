#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Removes DarkHelpDesk Companion (DC2) without changing ZeroTier or OpenSSH server setup.
#>
param(
  [switch]$Quiet
)

$ErrorActionPreference = "Stop"
$taskName = "DarkHelpDesk Companion (DC2)"
$root = Join-Path $env:ProgramData "DarkHelpDesk-DC2"

function Confirm-Dc2Uninstall {
  if ($Quiet) { return $true }
  Add-Type -AssemblyName System.Windows.Forms
  $text = "Uninstall DarkHelpDesk Companion (DC2)?`n`nThis removes the scheduled task, keys, known_hosts pin, and config. Existing ZeroTier and OpenSSH server settings stay in place."
  $result = [System.Windows.Forms.MessageBox]::Show($text, "DarkHelpDesk Companion (DC2)", "YesNo", "Question")
  return ($result -eq [System.Windows.Forms.DialogResult]::Yes)
}

if (-not (Confirm-Dc2Uninstall)) {
  Write-Host "Uninstall cancelled."
  exit 0
}

$statePath = Join-Path $root "state.json"
if (Test-Path -LiteralPath $statePath) {
  try {
    $state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
    if ($state.tunnelPid) {
      $proc = Get-Process -Id ([int]$state.tunnelPid) -ErrorAction SilentlyContinue
      if ($proc -and $proc.ProcessName -eq "ssh") {
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
      }
    }
  } catch {
    # Continue uninstall even if the tunnel process is already gone.
  }
}

Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue

if (Test-Path -LiteralPath $root) {
  Remove-Item -LiteralPath $root -Recurse -Force
}

$logDir = Join-Path $env:TEMP "DarkHelpDesk-DC2"
if (Test-Path -LiteralPath $logDir) {
  Remove-Item -LiteralPath $logDir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host "DarkHelpDesk Companion (DC2) uninstalled."
Write-Host "Removed scheduled task, keys, known_hosts pin, and config."
