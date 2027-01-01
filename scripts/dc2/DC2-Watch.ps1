# DarkHelpDesk Companion (DC2) watcher tick.
# Runs from the visible scheduled task of the same name. One invocation = one health check.

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $here "DC2-WatchCore.ps1")

function Get-Dc2Root {
  $programData = $env:ProgramData
  if (-not $programData) { $programData = "C:\ProgramData" }
  return (Join-Path $programData "DarkHelpDesk-DC2")
}

function Get-Dc2LogDir {
  $temp = $env:TEMP
  if (-not $temp) { $temp = [System.IO.Path]::GetTempPath() }
  return (Join-Path $temp "DarkHelpDesk-DC2")
}

function Write-Dc2Log {
  param([string]$Level, [string]$Message, $Fields = $null)
  $dir = Get-Dc2LogDir
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $entry = [ordered]@{
    time    = (Get-Date).ToUniversalTime().ToString("o")
    level   = $Level
    message = $Message
  }
  if ($Fields) { $entry.fields = $Fields }
  ($entry | ConvertTo-Json -Compress -Depth 6) | Add-Content -LiteralPath (Join-Path $dir "dc2.log") -Encoding UTF8
}

function Read-Dc2Json {
  param([string]$Path, $Fallback)
  if (-not (Test-Path -LiteralPath $Path)) { return $Fallback }
  try {
    return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json)
  } catch {
    return $Fallback
  }
}

function Write-Dc2Json {
  param([string]$Path, $Value)
  $tmp = "$Path.tmp"
  ($Value | ConvertTo-Json -Depth 6) | Set-Content -LiteralPath $tmp -Encoding UTF8
  Move-Item -LiteralPath $tmp -Destination $Path -Force
}

function Test-Dc2Tcp {
  param([string]$TargetHost, [int]$Port, [int]$TimeoutMs = 3000)
  if (-not $TargetHost) { return $false }
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $client.BeginConnect($TargetHost, $Port, $null, $null)
    if (-not $iar.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) { return $false }
    $client.EndConnect($iar)
    return $true
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

function Test-Dc2ZeroTierPeer {
  param([string]$LabIp)
  if (-not $LabIp) { return $false }
  $candidates = @(
    "zerotier-cli.bat",
    "C:\ProgramData\ZeroTier\One\zerotier-cli.bat",
    "C:\Program Files (x86)\ZeroTier\One\zerotier-cli.bat"
  )
  foreach ($cli in $candidates) {
    try {
      $out = & $cli peers 2>$null | Out-String
      if ($out -and $out.Contains($LabIp) -and ($out -match "DIRECT|RELAY")) { return $true }
    } catch {
      continue
    }
  }
  return $false
}

function Test-Dc2Mesh {
  param($Config)
  $port = [int]$Config.labProbePort
  if (Test-Dc2Tcp -TargetHost $Config.labTailscaleHost -Port $port) {
    return @{ meshUp = $true; via = "tailscale" }
  }
  if (Test-Dc2Tcp -TargetHost $Config.labZeroTierIp -Port $port) {
    return @{ meshUp = $true; via = "zerotier" }
  }
  if (Test-Dc2ZeroTierPeer -LabIp $Config.labZeroTierIp) {
    return @{ meshUp = $true; via = "zerotier-peer" }
  }
  return @{ meshUp = $false; via = "" }
}

function Get-Dc2TunnelProcess {
  param([int]$ProcessId, [int]$ReversePort)
  if ($ProcessId -le 0) { return $null }
  try {
    $proc = Get-Process -Id $ProcessId -ErrorAction Stop
    if ($proc.ProcessName -ne "ssh") { return $null }
    return $proc
  } catch {
    return $null
  }
}

function Stop-Dc2Tunnel {
  param($State, [string]$Reason)
  $pidValue = 0
  if ($State.tunnelPid) { $pidValue = [int]$State.tunnelPid }
  $proc = Get-Dc2TunnelProcess -ProcessId $pidValue -ReversePort 0
  if ($proc) {
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    Write-Dc2Log -Level "info" -Message "reverse tunnel dropped" -Fields @{ reason = $Reason; pid = $proc.Id }
  }
  $State.tunnelPid = 0
}

function Start-Dc2Tunnel {
  param($Config, $State, [string]$Root)
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  if ([int64]$State.nextRetryAt -gt $now) {
    Write-Dc2Log -Level "info" -Message "tunnel backoff" -Fields @{ waitMs = ([int64]$State.nextRetryAt - $now) }
    return
  }

  $existing = Get-Dc2TunnelProcess -ProcessId ([int]$State.tunnelPid) -ReversePort ([int]$Config.reverseSshPort)
  if ($existing) { return }

  $ssh = Join-Path $env:SystemRoot "System32\OpenSSH\ssh.exe"
  if (-not (Test-Path -LiteralPath $ssh)) { $ssh = "ssh.exe" }
  $keyPath = Join-Path $Root "dc2_ed25519"
  $knownHosts = Join-Path $Root "known_hosts"
  $args = Get-Dc2SshReverseArgs -Config $Config -KeyPath $keyPath -KnownHostsPath $knownHosts
  try {
    $proc = Start-Process -FilePath $ssh -ArgumentList $args -WindowStyle Hidden -PassThru
    Start-Sleep -Seconds 2
    if ($proc.HasExited) {
      throw "ssh exited immediately with code $($proc.ExitCode)"
    }
    $State.tunnelPid = $proc.Id
    $State.failCount = 0
    $State.nextRetryAt = 0
    Write-Dc2Log -Level "info" -Message "reverse tunnel established" -Fields @{
      pid = $proc.Id
      ddns = "$($Config.ddnsHost):$($Config.ddnsPort)"
      reverseSshPort = $Config.reverseSshPort
    }
  } catch {
    $State.failCount = [int]$State.failCount + 1
    $delay = Get-Dc2BackoffSeconds -Failures ([int]$State.failCount)
    $State.nextRetryAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + ($delay * 1000)
    $State.tunnelPid = 0
    Write-Dc2Log -Level "error" -Message "reverse tunnel failed" -Fields @{
      error = $_.Exception.Message
      failures = $State.failCount
      retrySec = $delay
    }
  }
}

$root = Get-Dc2Root
$configPath = Join-Path $root "dc2.json"
$statePath = Join-Path $root "state.json"
$lockPath = Join-Path $root "watch.lock"

New-Item -ItemType Directory -Force -Path $root | Out-Null
$lock = $null
try {
  $lock = [System.IO.File]::Open($lockPath, "OpenOrCreate", "ReadWrite", "None")
} catch {
  exit 0
}

try {
  $config = Read-Dc2Json -Path $configPath -Fallback $null
  if (-not $config) {
    Write-Dc2Log -Level "error" -Message "dc2.json missing"
    exit 1
  }
  $state = Read-Dc2Json -Path $statePath -Fallback (New-Dc2WatchState)
  if (-not $state.consecutiveUp) { $state | Add-Member -NotePropertyName consecutiveUp -NotePropertyValue 0 -Force }
  $mesh = Test-Dc2Mesh -Config $config
  $decision = Step-Dc2Watch -State $state -MeshUp ([bool]$mesh.meshUp)
  Write-Dc2Log -Level "info" -Message "health check" -Fields @{
    meshUp = $mesh.meshUp
    via = $mesh.via
    wantTunnel = $decision.wantTunnel
    tearDown = $decision.tearDownTunnel
    reason = $decision.reason
    consecutiveUp = $decision.consecutiveUp
    consecutiveDown = $decision.consecutiveDown
  }

  if ($decision.tearDownTunnel) {
    Stop-Dc2Tunnel -State $state -Reason "mesh recovered"
  } elseif ($decision.wantTunnel) {
    Start-Dc2Tunnel -Config $config -State $state -Root $root
  } elseif (-not $decision.wantTunnel -and [int]$state.tunnelPid -gt 0 -and [int]$decision.consecutiveUp -ge 2) {
    Stop-Dc2Tunnel -State $state -Reason "mesh recovered"
  }

  Write-Dc2Json -Path $statePath -Value $state
} finally {
  if ($lock) { $lock.Close() }
}
