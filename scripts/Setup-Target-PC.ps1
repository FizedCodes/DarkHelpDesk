#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Prepares a target PC for DarkHelpDesk SSH over the ZeroTier subnet.

.DESCRIPTION
  Removes the legacy DarkTech-ZeroTier-Block-Peers rule if it is present, including
  any copy that hardcoded a single Lab ZeroTier address.
  SSH stays reachable only from 10.241.0.0/16 and uses key-only authentication.
  Changing Lab's ZeroTier IP later cannot lock DarkHelpDesk out.
#>

$ErrorActionPreference = "Stop"
$peerCidr = "10.241.0.0/16"
$legacyBlock = "DarkTech-ZeroTier-Block-Peers"
$sshAllow = "DarkHelpDesk-Allow-ZeroTier-SSH"

$legacy = Get-NetFirewallRule -DisplayName $legacyBlock -ErrorAction SilentlyContinue
if ($legacy) {
  Write-Host "Removing legacy rule $legacyBlock"
  $legacy | Remove-NetFirewallRule
}

Get-NetFirewallRule -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -like "DarkHelpDesk-Coop*" -or $_.DisplayName -like "DarkHelpDesk-CoopBlock-*" } |
  Remove-NetFirewallRule

$existingAllow = Get-NetFirewallRule -DisplayName $sshAllow -ErrorAction SilentlyContinue
if ($existingAllow) {
  $existingAllow | Remove-NetFirewallRule
}

New-NetFirewallRule `
  -DisplayName $sshAllow `
  -Direction Inbound `
  -Action Allow `
  -Protocol TCP `
  -LocalPort 22 `
  -RemoteAddress $peerCidr `
  -Profile Any `
  -Description "Allow DarkHelpDesk SSH from the ZeroTier subnet only." |
  Out-Null

$sshdConfig = Join-Path $env:ProgramData "ssh\sshd_config"
if (Test-Path -LiteralPath $sshdConfig) {
  $text = Get-Content -LiteralPath $sshdConfig -Raw
  $updated = $text
  if ($updated -notmatch "(?im)^\s*PubkeyAuthentication\s+yes\s*$") {
    $updated = $updated.TrimEnd() + "`r`nPubkeyAuthentication yes`r`n"
  }
  if ($updated -notmatch "(?im)^\s*PasswordAuthentication\s+no\s*$") {
    $updated = $updated -replace "(?im)^\s*#?\s*PasswordAuthentication\s+\S+", "PasswordAuthentication no"
    if ($updated -notmatch "(?im)^\s*PasswordAuthentication\s+no\s*$") {
      $updated = $updated.TrimEnd() + "`r`nPasswordAuthentication no`r`n"
    }
  }
  if ($updated -ne $text) {
    Copy-Item -LiteralPath $sshdConfig -Destination "$sshdConfig.darkhelpdesk.bak" -Force
    Set-Content -LiteralPath $sshdConfig -Value $updated -Encoding ascii
    Restart-Service sshd -ErrorAction SilentlyContinue
  }
}

Write-Host "Target PC firewall reset."
Write-Host "Removed legacy $legacyBlock if it was present."
Write-Host "SSH is allowed from $peerCidr with key-only authentication."
Write-Host "Lab can change its ZeroTier IP without locking out access."
