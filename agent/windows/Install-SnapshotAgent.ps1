# Installs VNC Backup (periodic snapshot capture) on a friend PC. Run as Administrator.
# Usage:
#   .\Install-SnapshotAgent.ps1 -ServerBaseUrl https://<lab>:3844 -DeviceId <host-id> -AgentToken <token-from-web-ui>
# Creates: a Windows service (control/polling, Session 0) plus a per-user
# logon task running the capture helper in the interactive session.
param(
  [Parameter(Mandatory)][string]$ServerBaseUrl,
  [Parameter(Mandatory)][string]$DeviceId,
  [Parameter(Mandatory)][string]$AgentToken,
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$serviceName = 'DarkHelpDeskSnapshotAgent'
$helperTask = 'DarkHelpDesk-SnapshotHelper'
$installDir = "$env:ProgramFiles\DarkHelpDesk\SnapshotAgent"
$configDir = "$env:ProgramData\DarkHelpDesk\SnapshotAgent"

if ($Uninstall) {
  Stop-Service $serviceName -ErrorAction SilentlyContinue
  sc.exe delete $serviceName | Out-Null
  Unregister-ScheduledTask -TaskName $helperTask -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host 'VNC Backup agent removed. Snapshots already on the server are kept until retention prunes them.'
  return
}

New-Item -ItemType Directory -Force -Path $installDir, $configDir | Out-Null
Copy-Item "$PSScriptRoot\DarkHelpDesk.SnapshotService.ps1", "$PSScriptRoot\DarkHelpDesk.SnapshotHelper.ps1", "$PSScriptRoot\DarkHelpDesk.SnapshotStatus.ps1" -Destination $installDir -Force
$agentJson = @{ serverBaseUrl = $ServerBaseUrl; deviceId = $DeviceId; token = $AgentToken } | ConvertTo-Json
[IO.File]::WriteAllText((Join-Path $configDir 'agent.json'), $agentJson, (New-Object System.Text.UTF8Encoding $false))
# Token is readable only by SYSTEM/Administrators plus the logged-on users who run the helper.
icacls $configDir /grant 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' 'Users:(OI)(CI)R' | Out-Null

$ps = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
# powershell.exe is not a service executable (SCM error 1053 on Windows 10
# and 11), so compile the ServiceBase host with the in-box .NET Framework
# compiler and register that .exe as the service binary instead.
Copy-Item "$PSScriptRoot\SnapshotServiceHost.cs" -Destination $installDir -Force
$csc = @(
  "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
  "$env:SystemRoot\Microsoft.NET\Framework\v4.0.30319\csc.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $csc) { throw 'csc.exe (.NET Framework 4.x) not found. It ships with Windows 10 and 11; enable .NET Framework and retry.' }
$serviceExe = Join-Path $installDir 'DarkHelpDeskSnapshotService.exe'
$frameworkRef = Join-Path (Split-Path $csc) 'System.ServiceProcess.dll'
& $csc /nologo /target:exe /out:$serviceExe /reference:$frameworkRef (Join-Path $installDir 'SnapshotServiceHost.cs')
if ($LASTEXITCODE -ne 0) { throw "Failed to compile the snapshot service host (csc exit $LASTEXITCODE)." }
if (Get-Service $serviceName -ErrorAction SilentlyContinue) {
  Stop-Service $serviceName -ErrorAction SilentlyContinue
  sc.exe config $serviceName binPath= "`"$serviceExe`"" | Out-Null
} else {
  New-Service -Name $serviceName -DisplayName 'DarkHelpDesk VNC Backup Agent' `
    -BinaryPathName "`"$serviceExe`"" -StartupType Automatic | Out-Null
}
sc.exe failure $serviceName reset= 60 actions= restart/5000/restart/5000/restart/5000 | Out-Null

$action = New-ScheduledTaskAction -Execute $ps -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$installDir\DarkHelpDesk.SnapshotHelper.ps1`""
$trigger = New-ScheduledTaskTrigger -AtLogOn
$principal = New-ScheduledTaskPrincipal -GroupId 'BUILTIN\Users' -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $helperTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

Start-Service $serviceName
Start-ScheduledTask -TaskName $helperTask
Write-Host "Installed. Use Start/Stop VNC Backup on this PC's page in the web UI; closing the status window does not stop capture."
