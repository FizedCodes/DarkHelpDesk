$ErrorActionPreference = "Stop"
$raw = [Console]::In.ReadToEnd()
if (-not $raw) { throw "Enrollment payload missing" }
if ($raw.Length -gt 16384) { throw "Enrollment payload too large" }
try {
  $response = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3844/api/connectivity/enroll" -ContentType "application/json" -Body $raw -TimeoutSec 15
  $response | ConvertTo-Json -Depth 6 -Compress
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
