# Testable DC2 watcher core. Dot-source from DC2-Watch.ps1.

$script:Dc2Debounce = 2
$script:Dc2TaskName = "DarkHelpDesk Companion (DC2)"

function New-Dc2WatchState {
  [pscustomobject]@{
    consecutiveUp   = 0
    consecutiveDown = 0
    tunnelWanted    = $false
    failCount       = 0
    nextRetryAt     = 0
  }
}

function Step-Dc2Watch {
  param(
    [Parameter(Mandatory = $true)]$State,
    [Parameter(Mandatory = $true)][bool]$MeshUp
  )

  if ($MeshUp) {
    $State.consecutiveUp = [int]$State.consecutiveUp + 1
    $State.consecutiveDown = 0
  } else {
    $State.consecutiveDown = [int]$State.consecutiveDown + 1
    $State.consecutiveUp = 0
  }

  $decision = [pscustomobject]@{
    meshUp          = $MeshUp
    wantTunnel      = [bool]$State.tunnelWanted
    tearDownTunnel  = $false
    consecutiveUp   = [int]$State.consecutiveUp
    consecutiveDown = [int]$State.consecutiveDown
    reason          = ""
  }

  if (-not $MeshUp -and [int]$State.consecutiveDown -ge $script:Dc2Debounce) {
    $State.tunnelWanted = $true
    $decision.wantTunnel = $true
    $decision.reason = "mesh down after debounce; establish DDNS reverse tunnel"
    return $decision
  }

  if ($MeshUp -and [int]$State.consecutiveUp -ge $script:Dc2Debounce -and [bool]$State.tunnelWanted) {
    $State.tunnelWanted = $false
    $decision.wantTunnel = $false
    $decision.tearDownTunnel = $true
    $decision.reason = "mesh recovered after debounce; drop DDNS reverse tunnel"
    return $decision
  }

  $decision.wantTunnel = [bool]$State.tunnelWanted
  if ($State.tunnelWanted) {
    $decision.reason = "holding DDNS reverse tunnel until mesh recovery is confirmed"
  } elseif ($MeshUp) {
    $decision.reason = "mesh reachable; no tunnel"
  } else {
    $decision.reason = "mesh miss; waiting for debounce before opening tunnel"
  }
  return $decision
}

function Get-Dc2BackoffSeconds {
  param([int]$Failures)
  if ($Failures -lt 1) { $Failures = 1 }
  $base = 5.0
  $max = 600.0
  $exp = [Math]::Min($max, $base * [Math]::Pow(2, $Failures - 1))
  $jitter = $exp * 0.2
  $delta = ((Get-Random -Minimum 0 -Maximum 10000) / 10000.0 * 2.0 - 1.0) * $jitter
  $out = [Math]::Min($max, [Math]::Max($base / 2.0, $exp + $delta))
  return [int][Math]::Ceiling($out)
}

function Get-Dc2SshReverseArgs {
  param($Config, [string]$KeyPath, [string]$KnownHostsPath)
  return @(
    "-N",
    "-R", ("127.0.0.1:{0}:127.0.0.1:{1}" -f $Config.reverseSshPort, $Config.friendSshPort),
    "-i", $KeyPath,
    "-o", "IdentitiesOnly=yes",
    "-o", "BatchMode=yes",
    "-o", "PasswordAuthentication=no",
    "-o", "KbdInteractiveAuthentication=no",
    "-o", "StrictHostKeyChecking=yes",
    "-o", ("UserKnownHostsFile={0}" -f $KnownHostsPath),
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    "-o", "ExitOnForwardFailure=yes",
    "-p", [string]$Config.ddnsPort,
    ("{0}@{1}" -f $Config.sshUser, $Config.ddnsHost)
  )
}
