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

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

function Write-InstallLog {
  param([string]$Message)
  $safe = $Message
  if ($script:TailscaleAuthKey) { $safe = $safe.Replace($script:TailscaleAuthKey, "[redacted]") }
    if ($script:ZeroTierApiToken) { $safe = $safe.Replace($script:ZeroTierApiToken, "[redacted]") }
  if ($script:EnrollmentToken) { $safe = $safe.Replace($script:EnrollmentToken, "[redacted]") }
  Add-Content -LiteralPath $logPath -Value ("{0} {1}" -f (Get-Date).ToUniversalTime().ToString("o"), $safe)
  Write-Host $safe
}

function Test-Tcp {
  param([string]$TargetHost, [int]$Port, [int]$TimeoutMs = 1500)
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $pending = $client.BeginConnect($TargetHost, $Port, $null, $null)
    if (-not $pending.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) { return $false }
    $client.EndConnect($pending)
    return $true
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

function Find-Tailscale {
  $command = Get-Command tailscale.exe -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }
  $path = Join-Path $env:ProgramFiles "Tailscale\tailscale.exe"
  if (Test-Path -LiteralPath $path) { return $path }
}

function Get-LabPaths {
  $tsPath = Find-Tailscale
  $tsIp = ""
  if ($tsPath) {
    $tsIp = [string](& $tsPath ip -4 2>$null | Select-Object -First 1)
    if ($LASTEXITCODE -ne 0 -or $tsIp -notmatch "^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.") { $tsIp = "" }
  }
  $interfaces = @(Get-NetIPAddress -AddressState Preferred -ErrorAction SilentlyContinue)
  $ztIp = [string]($interfaces | Where-Object { $_.AddressFamily -eq "IPv4" -and $_.IPAddress -like "10.241.*" } | Select-Object -First 1 -ExpandProperty IPAddress)
  $lanPrefix = $labLanIp -replace "\.[0-9]+$", ".*"
  $lanIp = [string]($interfaces | Where-Object { $_.AddressFamily -eq "IPv4" -and $_.IPAddress -like $lanPrefix } | Select-Object -First 1 -ExpandProperty IPAddress)
  $ipv6 = [string]($interfaces | Where-Object { $_.AddressFamily -eq "IPv6" -and $_.IPAddress -match "^[23][0-9a-f]{0,3}:" } | Select-Object -First 1 -ExpandProperty IPAddress)
  $tsUrl = [uri]$enrollTailscaleUrl
  $ztUrl = [uri]$enrollZeroTierUrl
  $lanUrl = [uri]$enrollLanUrl
  $tsEnroll = [bool]($tsIp -and (Test-Tcp -TargetHost $tsUrl.Host -Port $tsUrl.Port))
  $ztEnroll = [bool]($ztIp -and (Test-Tcp -TargetHost $ztUrl.Host -Port $ztUrl.Port))
  $lanEnroll = [bool]($lanIp -and (Test-Tcp -TargetHost $lanUrl.Host -Port $lanUrl.Port))
  return @{
    tailscaleIp = if ($tsEnroll -or ($tsIp -and (Test-Tcp -TargetHost $tsUrl.Host -Port 22))) { $tsIp } else { "" }
    zerotierIp = if ($ztEnroll -or ($ztIp -and (Test-Tcp -TargetHost $ztUrl.Host -Port 22))) { $ztIp } else { "" }
    lanIp = if ($lanEnroll -or ($lanIp -and (Test-Tcp -TargetHost $lanUrl.Host -Port 22))) { $lanIp } else { "" }
    tailscaleEnroll = $tsEnroll
    zerotierEnroll = $ztEnroll
    lanEnroll = $lanEnroll
    ipv6 = if ($ipv6 -and (Test-Tcp -TargetHost $labIpv6Host -Port $enrollSshPort)) { $ipv6 } else { "" }
  }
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
$script:EnrollmentToken = [string]$installCfg.enrollmentToken
$labIpv6Host = [string]$installCfg.labIpv6Host
$labLanIp = [string]$installCfg.labLanIp
if (-not $labLanIp) { $labLanIp = "192.168.5.110" }
$labTailscaleHost = [string]$installCfg.labTailscaleHost
if (-not $labTailscaleHost) { $labTailscaleHost = "lab.mouse-rudd.ts.net" }
$labZeroTierIp = [string]$installCfg.labZeroTierIp
if (-not $labZeroTierIp) { $labZeroTierIp = "10.241.72.0" }
$enrollSshPort = 47822
if ($installCfg.enrollSshPort) { $enrollSshPort = [int]$installCfg.enrollSshPort }
$enrollTailscaleUrl = [string]$installCfg.enrollTailscaleUrl
if (-not $enrollTailscaleUrl) { $enrollTailscaleUrl = "https://lab.mouse-rudd.ts.net/api/connectivity/enroll" }
$enrollLanUrl = [string]$installCfg.enrollLanUrl
if (-not $enrollLanUrl) { $enrollLanUrl = "http://192.168.5.110:3845/api/connectivity/enroll" }
$enrollZeroTierUrl = [string]$installCfg.enrollZeroTierUrl
if (-not $enrollZeroTierUrl) { $enrollZeroTierUrl = "http://10.241.72.0:3845/api/connectivity/enroll" }

Write-InstallLog "Checking existing routes to Lab..."
$routes = Get-LabPaths
$installTailscale = $false
$joinTailscale = $false
$installZeroTier = $false
$joinZeroTier = $false
if (-not ($routes.lanIp -or $routes.tailscaleIp -or $routes.zerotierIp -or $routes.ipv6)) {
  if ($Quiet) { throw "No existing route to Lab is reachable. Run interactively to choose a mesh provider." }
  Write-Host "No existing route to Lab is reachable. Choose one mesh provider."
  Write-Host "[1] ZeroTier"
  Write-Host "[2] Tailscale"
  $choice = Read-Host "Choose 1 or 2"
  if ($choice -eq "1") {
    $installZeroTier = -not [bool](Get-Service -Name "ZeroTierOneService" -ErrorAction SilentlyContinue)
    $joinZeroTier = $true
  } elseif ($choice -eq "2") {
    $installTailscale = -not [bool](Find-Tailscale)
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
  if (-not $script:TailscaleAuthKey) {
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
      $tsPath = Find-Tailscale
      if (-not $tsPath) { throw "Tailscale installation failed." }
      & $tsPath up --auth-key $script:TailscaleAuthKey --unattended | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "Tailscale could not join the tailnet." }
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

if ($joinTailscale -or $joinZeroTier) {
  for ($attempt = 0; $attempt -lt 10; $attempt++) {
    $routes = Get-LabPaths
    if ($routes.lanIp -or $routes.tailscaleIp -or $routes.zerotierIp -or $routes.ipv6) { break }
    Start-Sleep -Seconds 2
  }
}
$available = @("lanIp", "tailscaleIp", "zerotierIp", "ipv6" | Where-Object { $routes[$_] })
if (-not ($routes.tailscaleEnroll -or $routes.lanEnroll -or $routes.zerotierEnroll -or $routes.ipv6)) {
  throw "No enrollment listener can reach Lab. Check the Lab enrollment listeners and mesh approval."
}
Write-InstallLog ("Reachable enrollment routes: " + ($available -join ", "))

$required = @("known_hosts", "dhd-connectivity-agent.exe", "Uninstall-Agent.ps1")
foreach ($name in $required) {
  $src = Join-Path $here $name
  if (-not (Test-Path -LiteralPath $src)) {
    throw "Installer payload is missing $name"
  }
}

New-Item -ItemType Directory -Force -Path $installDir | Out-Null
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
Copy-Item -LiteralPath (Join-Path $here "known_hosts") -Destination (Join-Path $dataDir "known_hosts") -Force
Copy-Item -LiteralPath (Join-Path $here "Uninstall-Agent.ps1") -Destination (Join-Path $dataDir "Uninstall-Agent.ps1") -Force

icacls $dataDir /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" | Out-Null

$keyPath = Join-Path $dataDir "host_ed25519"
if (-not (Test-Path -LiteralPath $keyPath)) {
  Write-InstallLog "Generating this PC's enrollment key"
  & ssh-keygen -t ed25519 -f $keyPath -N '""' -C ("dhd-" + $env:COMPUTERNAME) -q
}
if (-not (Test-Path -LiteralPath $keyPath)) { throw "Could not create the local enrollment key" }
icacls $keyPath /inheritance:r /grant:r "SYSTEM:F" "Administrators:F" | Out-Null
$publicKey = [string](& ssh-keygen -y -f $keyPath)
if ($LASTEXITCODE -ne 0 -or $publicKey -notmatch "^ssh-ed25519 ") { throw "Could not read the existing PC enrollment key." }
$publicKey = $publicKey.Trim()

$machineId = ""
try { $machineId = [string](Get-ItemProperty -Path "HKLM:\SOFTWARE\Microsoft\Cryptography" -Name MachineGuid).MachineGuid } catch { $machineId = "" }
if (-not $machineId) { $machineId = $env:COMPUTERNAME }



$enrollBody = @{
  token = $script:EnrollmentToken
  machineId = $machineId
  hostname = $env:COMPUTERNAME
  windowsUsername = $env:USERNAME
  publicKey = $publicKey
  zerotierIp = $routes.zerotierIp
  tailscaleIp = $routes.tailscaleIp
  lanIp = $routes.lanIp
  ipv6 = $routes.ipv6
} | ConvertTo-Json -Compress

function Invoke-HttpEnroll {
  param([string]$Url)
  try {
    Write-InstallLog ("Enrolling with Lab at " + $Url)
    return Invoke-RestMethod -Method Post -Uri $Url -ContentType "application/json" -Body $enrollBody -TimeoutSec 8
  } catch {
    $status = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 }
    if ($status -in @(400, 401, 403, 409, 429)) { throw ("Lab rejected enrollment, HTTP " + $status + ". Check the installer token and enrollment log.") }
    Write-InstallLog ("Enrollment path failed: " + $Url)
    return $null
  }
}

$enrolled = $null
$enrollPath = ""
if ($routes.tailscaleEnroll) {
  $enrolled = Invoke-HttpEnroll -Url $enrollTailscaleUrl
  if ($enrolled) { $enrollPath = "Tailscale HTTPS" }
}
if (-not $enrolled -and $routes.lanEnroll) {
  $enrolled = Invoke-HttpEnroll -Url $enrollLanUrl
  if ($enrolled) { $enrollPath = "LAN 3845" }
}
if (-not $enrolled -and $routes.zerotierEnroll) {
  $enrolled = Invoke-HttpEnroll -Url $enrollZeroTierUrl
  if ($enrolled) { $enrollPath = "ZeroTier 3845" }
}

if (-not $enrolled -and $routes.ipv6) {
  Write-InstallLog "Enrolling over IPv6 SSH 47822 as dhd-enroll"
  $enrollKeySrc = Join-Path $here "enroll_ed25519"
  $enrollKey = Join-Path $env:TEMP "dhd-enroll-ssh"
  if (Test-Path -LiteralPath $enrollKeySrc) {
    Copy-Item -LiteralPath $enrollKeySrc -Destination $enrollKey -Force
    icacls $enrollKey /inheritance:r /grant:r "SYSTEM:F" "Administrators:F" | Out-Null
    $payload = Join-Path $env:TEMP "dhd-enroll.json"
    Set-Content -LiteralPath $payload -Value $enrollBody -Encoding ASCII
    $known = Join-Path $dataDir "known_hosts"
    try {
      $sshOut = Get-Content -LiteralPath $payload -Raw | & ssh -6 -p $enrollSshPort -i $enrollKey -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$known -o PasswordAuthentication=no ("dhd-enroll@[" + $labIpv6Host + "]")
      if ($sshOut) {
        $enrolled = ($sshOut | Out-String) | ConvertFrom-Json
        $enrollPath = "IPv6 SSH 47822"
      }
    } catch {
      Write-InstallLog "IPv6 SSH enrollment failed"
    }
    Remove-Item -LiteralPath $payload -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $enrollKey -Force -ErrorAction SilentlyContinue
  } else {
    Write-InstallLog "IPv6 SSH enrollment key is missing from the installer"
  }
}

if (-not $enrolled -or -not $enrolled.agent) {
  throw "Enrollment with Lab failed. Check the enrollment token and that Lab is reachable."
}

Write-InstallLog ("Enrolled host " + $enrolled.hostId + " on reverse port " + $enrolled.reverseSshPort + " via " + $enrollPath)

$labClientKey = ([string]$enrolled.labClientPublicKey).Trim()
if ($labClientKey -notmatch "^(ssh-ed25519|ssh-rsa|ecdsa-sha2-[a-zA-Z0-9]+) [A-Za-z0-9+/=]+$") {
  throw "Lab did not return a valid SSH access key. Update Lab and download a new installer."
}
if ($labClientKey) {
  $authKeys = "C:\ProgramData\ssh\administrators_authorized_keys"
  New-Item -ItemType Directory -Force -Path "C:\ProgramData\ssh" | Out-Null
  $existingKeys = ""
  if (Test-Path -LiteralPath $authKeys) { $existingKeys = Get-Content -LiteralPath $authKeys -Raw }
  $keyBlob = $labClientKey.Split(" ")[1]
  if ($existingKeys -notmatch ("(?m)(?:^|\s)" + [regex]::Escape($keyBlob) + "(?:\s|$)")) {
    $separator = if ($existingKeys -and -not $existingKeys.EndsWith([string][char]10)) { [Environment]::NewLine } else { "" }
    [IO.File]::AppendAllText($authKeys, ($separator + $labClientKey + [Environment]::NewLine), [Text.Encoding]::ASCII)
  }
  icacls $authKeys /inheritance:r /grant:r "SYSTEM:F" "Administrators:F" | Out-Null
}

$existing = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($existing) {
  Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue
  (Get-Service -Name $serviceName).WaitForStatus("Stopped", [TimeSpan]::FromSeconds(15))
}

Copy-Item -LiteralPath (Join-Path $here "dhd-connectivity-agent.exe") -Destination (Join-Path $installDir "dhd-connectivity-agent.exe") -Force
[IO.File]::WriteAllText((Join-Path $dataDir "agent.json"), ($enrolled.agent | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
$binPath = Join-Path $installDir "dhd-connectivity-agent.exe"
if (-not $existing) {
  New-Service -Name $serviceName -BinaryPathName ('"' + $binPath + '"') -DisplayName $displayName -StartupType Automatic -Description "Keeps this PC reachable by DarkHelpDesk over existing mesh routes and IPv6." | Out-Null
}
sc.exe config $serviceName obj= LocalSystem start= auto | Out-Null
sc.exe failure $serviceName reset= 86400 actions= restart/1000/restart/1000/restart/5000 | Out-Null
sc.exe failureflag $serviceName 1 | Out-Null
sc.exe failure sshd reset= 86400 actions= restart/1000/restart/1000/restart/5000 | Out-Null
sc.exe failureflag sshd 1 | Out-Null
$watchdogAction = New-ScheduledTaskAction -Execute $binPath -Argument "-watchdog"
$watchdogBoot = New-ScheduledTaskTrigger -AtStartup
$watchdogMinute = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
$watchdogSettings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName "DHD Connectivity Agent Watchdog" -Action $watchdogAction -Trigger @($watchdogBoot, $watchdogMinute) -Settings $watchdogSettings -User "SYSTEM" -RunLevel Highest -Force | Out-Null
Start-Service -Name $serviceName

Write-InstallLog "DHD Connectivity Agent installed."
Write-InstallLog "Service name: DHDConnectivityAgent"
exit 0
