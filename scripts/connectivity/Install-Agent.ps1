#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Installs the DHD Connectivity Agent Windows service and the legs chosen by detection.
#>
param(
  [string]$PayloadDir = "",
  [switch]$Quiet
)

$ErrorActionPreference = "Stop"
$here = if ($PayloadDir) { $PayloadDir } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$serviceName = "DHDConnectivityAgent"
$displayName = "DHD Connectivity Agent"
$installDir = Join-Path ${env:ProgramFiles} "DHD Connectivity Agent"
$dataDir = Join-Path $env:ProgramData "DarkHelpDesk\ConnectivityAgent"
$logDir = Join-Path $env:ProgramData "DHD"
$logPath = Join-Path $logDir "install.log"
$ztNetwork = "2873fd00f2a7b6d9"
$labLanIp = "192.168.5.110"

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Write-InstallLog {
  param([string]$Message)
  $safe = $Message
  if ($script:TailscaleAuthKey) { $safe = $safe.Replace($script:TailscaleAuthKey, "[redacted]") }
  if ($script:ZeroTierApiToken) { $safe = $safe.Replace($script:ZeroTierApiToken, "[redacted]") }
  Add-Content -LiteralPath $logPath -Value ("{0} {1}" -f (Get-Date).ToUniversalTime().ToString("o"), $safe)
  Write-Host $safe
}

function Test-Tcp {
  param([string]$TargetHost, [int]$Port, [int]$TimeoutMs = 1500)
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $iar = $client.BeginConnect($TargetHost, $Port, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne($TimeoutMs, $false)
    if (-not $ok) { $client.Close(); return $false }
    $client.EndConnect($iar)
    $client.Close()
    return $true
  } catch {
    return $false
  }
}

function Test-GlobalIPv6 {
  $addrs = Get-NetIPAddress -AddressFamily IPv6 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike "fe80*" -and $_.IPAddress -ne "::1" -and $_.PrefixOrigin -ne "WellKnown" }
  return [bool]$addrs
}

function Test-SameLanSubnet {
  $addrs = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -like "192.168.5.*" }
  return [bool]$addrs
}

function Get-ZeroTierCli {
  $candidates = @(
    (Join-Path ${env:ProgramFiles(x86)} "ZeroTier\One\zerotier-cli.bat"),
    (Join-Path $env:ProgramFiles "ZeroTier\One\zerotier-cli.bat"),
    "zerotier-cli"
  )
  foreach ($item in $candidates) {
    if ($item -eq "zerotier-cli") {
      if (Get-Command zerotier-cli -ErrorAction SilentlyContinue) { return "zerotier-cli" }
    } elseif (Test-Path -LiteralPath $item) {
      return $item
    }
  }
  return "zerotier-cli"
}

$installCfg = Get-Content -LiteralPath (Join-Path $here "install.json") -Raw | ConvertFrom-Json
$script:TailscaleAuthKey = [string]$installCfg.tailscaleAuthKey
$script:ZeroTierApiToken = [string]$installCfg.zerotierApiToken
$labIpv6Host = [string]$installCfg.labIpv6Host
$labIpv6Port = [int]$installCfg.labIpv6Port

Write-InstallLog "Detecting Tailscale, ZeroTier, IPv6, and Lab LAN..."

$tailscaleInstalled = [bool](Get-Command tailscale -ErrorAction SilentlyContinue) -or (Test-Path "$env:ProgramFiles\Tailscale\tailscale.exe")
$tailscaleJoined = $false
if ($tailscaleInstalled) {
  try {
    $tsStatus = & tailscale status 2>$null
    $tailscaleJoined = [bool]$tsStatus
  } catch { $tailscaleJoined = $false }
}
$zerotierInstalled = [bool](Get-Service -Name "ZeroTierOneService" -ErrorAction SilentlyContinue)
$zerotierJoined = $false
$ztCli = Get-ZeroTierCli
if ($zerotierInstalled) {
  try {
    $ztList = & $ztCli listnetworks 2>$null
    $zerotierJoined = [bool]($ztList | Select-String $ztNetwork)
  } catch { $zerotierJoined = $false }
}
$meshPresent = $tailscaleInstalled -or $tailscaleJoined -or $zerotierInstalled -or $zerotierJoined
$globalIpv6 = Test-GlobalIPv6
$labIpv6Reachable = $false
if ($globalIpv6) { $labIpv6Reachable = Test-Tcp -TargetHost $labIpv6Host -Port $labIpv6Port }
$ipv6On = $globalIpv6 -and $labIpv6Reachable
$labLanReachable = (Test-Tcp -TargetHost $labLanIp -Port 22) -or (Test-Tcp -TargetHost $labLanIp -Port 3844)
$sameLanSubnet = Test-SameLanSubnet
$labOnLan = $labLanReachable -or $sameLanSubnet

$installTailscale = $false
$joinTailscale = $false
$installZeroTier = $false
$joinZeroTier = $false
$setupIpv6 = $false

if ($labOnLan) {
  Write-InstallLog "Lab is on the LAN. Installing Tailscale and ZeroTier, and the IPv6 reverse tunnel if IPv6 works."
  $installTailscale = -not $tailscaleInstalled
  $joinTailscale = -not $tailscaleJoined
  $installZeroTier = -not $zerotierInstalled
  $joinZeroTier = -not $zerotierJoined
  $setupIpv6 = $ipv6On
  if (-not $ipv6On) { Write-InstallLog "Skipped IPv6 reverse tunnel: IPv6 is off." }
} elseif ($ipv6On) {
  Write-InstallLog "Lab is not on the LAN. IPv6 works. Setting up the IPv6 reverse SSH link only. Mesh can be added later from the dashboard."
  $setupIpv6 = $true
} elseif ($meshPresent) {
  Write-InstallLog "Lab is not on the LAN. Using the mesh already installed on this PC."
} else {
  Write-Host "Lab is not on the LAN and IPv6 is off."
  Write-Host "[1] ZeroTier headless, joined to network 2873fd00f2a7b6d9"
  Write-Host "[2] Tailscale, joined to the tailnet"
  $choice = Read-Host "Choose 1 or 2:"
  if ($choice -eq "1") {
    $installZeroTier = -not $zerotierInstalled
    $joinZeroTier = $true
  } elseif ($choice -eq "2") {
    $installTailscale = -not $tailscaleInstalled
    $joinTailscale = $true
  } else {
    throw "Choose 1 or 2."
  }
}

function Ensure-OpenSshCapability {
  param([string]$Name)
  $cap = Get-WindowsCapability -Online | Where-Object { $_.Name -like "$Name*" } | Select-Object -First 1
  if (-not $cap) {
    Write-InstallLog "Windows capability $Name was not found."
    return
  }
  if ($cap.State -ne "Installed") {
    Write-InstallLog "Installing $Name"
    Add-WindowsCapability -Online -Name $cap.Name | Out-Null
  }
}

Ensure-OpenSshCapability -Name "OpenSSH.Client"
Ensure-OpenSshCapability -Name "OpenSSH.Server"
$sshd = Get-Service -Name sshd -ErrorAction SilentlyContinue
if ($sshd) {
  if ($sshd.StartType -eq "Disabled") { Set-Service -Name sshd -StartupType Automatic }
  if ($sshd.Status -ne "Running") { Start-Service sshd }
}

if ($installTailscale -or $joinTailscale) {
  if (-not $script:TailscaleAuthKey -and -not $tailscaleJoined) {
    Write-InstallLog "Skipped Tailscale: no one-time auth key is configured."
  } else {
    if ($installTailscale) {
      Write-InstallLog "Installing Tailscale"
      $msi = Join-Path $env:TEMP "tailscale-setup.msi"
      Invoke-WebRequest -Uri "https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi" -OutFile $msi
      Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /qn" -Wait
      $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
    }
    if ($joinTailscale -and $script:TailscaleAuthKey) {
      Write-InstallLog "Joining Tailscale"
      & tailscale up --auth-key $script:TailscaleAuthKey --unattended | Out-Null
    } elseif ($joinTailscale -and $tailscaleJoined) {
      Write-InstallLog "Tailscale already joined"
    }
  }
}

if ($installZeroTier -or $joinZeroTier) {
  if ($installZeroTier) {
    Write-InstallLog "Installing ZeroTier"
    $msi = Join-Path $env:TEMP "ZeroTierOne.msi"
    Invoke-WebRequest -Uri "https://download.zerotier.com/dist/ZeroTier%20One.msi" -OutFile $msi
    Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /qn" -Wait
  }
  if ($joinZeroTier) {
    $ztCli = Get-ZeroTierCli
    Write-InstallLog "Joining ZeroTier network $ztNetwork"
    & $ztCli join $ztNetwork | Out-Null
    $info = (& $ztCli info 2>$null | Select-Object -First 1)
    $id = $null
    if ($info) {
      $parts = @($info -split "\s+")
      if ($parts.Count -ge 3) { $id = $parts[2] }
    }
    if ($script:ZeroTierApiToken -and $id) {
      try {
        Invoke-RestMethod -Method Post -Uri "https://api.zerotier.com/api/v1/network/$ztNetwork/member/$id" -Headers @{ Authorization = "bearer $($script:ZeroTierApiToken)" } -ContentType "application/json" -Body '{"config":{"authorized":true}}' | Out-Null
        Write-InstallLog "ZeroTier member authorized"
      } catch {
        Write-InstallLog "ZeroTier pending approval"
      }
    } else {
      Write-InstallLog "ZeroTier pending approval"
    }
  }
}

if (-not $setupIpv6) {
  Write-InstallLog "IPv6 reverse tunnel was not started by this install branch."
}

$required = @("agent.json", "host_ed25519", "known_hosts", "dhd-connectivity-agent.exe", "Uninstall-Agent.ps1")
foreach ($name in $required) {
  $src = Join-Path $here $name
  if (-not (Test-Path -LiteralPath $src)) {
    throw "Installer payload is missing $name"
  }
}

New-Item -ItemType Directory -Force -Path $installDir | Out-Null
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
Copy-Item -LiteralPath (Join-Path $here "dhd-connectivity-agent.exe") -Destination (Join-Path $installDir "dhd-connectivity-agent.exe") -Force
Copy-Item -LiteralPath (Join-Path $here "agent.json") -Destination (Join-Path $dataDir "agent.json") -Force
Copy-Item -LiteralPath (Join-Path $here "host_ed25519") -Destination (Join-Path $dataDir "host_ed25519") -Force
Copy-Item -LiteralPath (Join-Path $here "known_hosts") -Destination (Join-Path $dataDir "known_hosts") -Force
Copy-Item -LiteralPath (Join-Path $here "Uninstall-Agent.ps1") -Destination (Join-Path $dataDir "Uninstall-Agent.ps1") -Force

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

Write-InstallLog "DHD Connectivity Agent installed."
Write-InstallLog "Service name: DHDConnectivityAgent"
exit 0
