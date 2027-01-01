# Control service (Session 0): polls the server for desired capture state,
# supervises the per-user helper, and forwards acknowledgements.
# It never captures the screen itself. Stopping happens only from the web UI:
# this loop just applies the server's desired_state.
param([string]$ConfigDir = "$env:ProgramData\DarkHelpDesk\SnapshotAgent")
$ErrorActionPreference = 'Continue'
# Pin TLS 1.2: Windows 10's .NET Framework default may be lower (see helper).
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$configPath = Join-Path $ConfigDir 'agent.json'
$desiredPath = Join-Path $ConfigDir 'desired.json'
$helperStatePath = Join-Path $ConfigDir 'helper-state.json'
$helperTask = 'DarkHelpDesk-SnapshotHelper'
$lastAck = ''

function Read-Json([string]$Path) { if (Test-Path $Path) { try { return Get-Content $Path -Raw | ConvertFrom-Json } catch { return $null } }; return $null }

while ($true) {
  try {
    $config = Read-Json $configPath
    if ($config) {
      $headers = @{ Authorization = "Bearer $($config.token)" }
      $base = "$($config.serverBaseUrl.TrimEnd('/'))/api/agent/devices/$($config.deviceId)"
      $state = Invoke-RestMethod -Method Get -Uri "$base/capture-state" -Headers $headers
      # Atomic replace so the helper never reads a half-written file.
      $tmp = "$desiredPath.tmp"
      [IO.File]::WriteAllText($tmp, ($state | ConvertTo-Json), (New-Object System.Text.UTF8Encoding $false))
      Move-Item -Force $tmp $desiredPath

      # (Re)start the helper if it is not running in the interactive session.
      $helper = Read-Json $helperStatePath
      $helperStale = (-not $helper) -or (((Get-Date).ToUniversalTime() - [datetime]$helper.at).TotalSeconds -gt 20)
      $task = Get-ScheduledTask -TaskName $helperTask -ErrorAction SilentlyContinue
      if ($task -and ($task.State -ne 'Running' -or $helperStale)) { Start-ScheduledTask -TaskName $helperTask }

      # Acknowledge a newly applied state once the helper confirms it.
      if ($helper -and $helper.capture_job_id -eq $state.capture_job_id) {
        $ackKey = "$($state.capture_job_id):$($helper.applied_state)"
        if ($ackKey -ne $lastAck -and $helper.applied_state -in @('running', 'stopped')) {
          Invoke-RestMethod -Method Post -Uri "$base/capture-state/ack" -Headers $headers -ContentType 'application/json' `
            -Body (@{ capture_job_id = $state.capture_job_id; applied_state = $helper.applied_state } | ConvertTo-Json) | Out-Null
          $lastAck = $ackKey
        }
      }
    }
  } catch { /* Offline or server down: keep last desired state; retry. */ }
  Start-Sleep -Seconds 3
}
