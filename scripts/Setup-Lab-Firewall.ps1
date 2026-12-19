#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Blocks inbound traffic to Lab from the friend ZeroTier network 10.241.0.0/16.

.DESCRIPTION
  DarkHelpDesk is designed as a one-way helper: Lab opens outbound SSH to friend PCs.
  Friend machines should not be able to initiate connections back into Lab over ZeroTier.
  This script only adds an inbound block rule. It does not change outbound rules.
#>

$ruleName = "DarkHelpDesk-Block-ZeroTier-Inbound"
$remote = "10.241.0.0/16"

$existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host "Removing existing rule $ruleName"
  $existing | Remove-NetFirewallRule
}

New-NetFirewallRule `
  -DisplayName $ruleName `
  -Direction Inbound `
  -Action Block `
  -RemoteAddress $remote `
  -Profile Any `
  -Description "Block inbound connections from the friend ZeroTier network. Lab initiates outbound SSH only." |
  Out-Null

Write-Host "Firewall rule installed: inbound traffic from $remote is blocked on this Lab host."
Write-Host "Outbound connections from Lab to friend PCs are unchanged."
