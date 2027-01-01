param(
  [switch]$DryRun,
  [string]$RepoRoot = "",
  [string]$SshdConfig = "C:\ProgramData\ssh\sshd_config",
  [string]$ConnectivityPath = ""
)
$ErrorActionPreference = "Stop"
if (-not $RepoRoot) { $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path }
if (-not $ConnectivityPath) { $ConnectivityPath = Join-Path $RepoRoot "config\connectivity.json" }

Write-Host "DHD enrollment disable"
Write-Host "Removes the dhd-enroll Match block, firewall rules for TCP 3845, and turns the enroll listener off."
if ($DryRun) {
  Write-Host "Dry run made no changes."
  exit 0
}

if (Test-Path -LiteralPath $SshdConfig) {
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $backup = "$SshdConfig.dhd-enroll-disable-$stamp.bak"
  Copy-Item -LiteralPath $SshdConfig -Destination $backup -Force
  $text = Get-Content -LiteralPath $SshdConfig -Raw
  $start = $text.IndexOf("# BEGIN DHD-ENROLL")
  $end = $text.IndexOf("# END DHD-ENROLL")
  if ($start -ge 0 -and $end -gt $start) {
    $next = $text.Substring(0, $start) + $text.Substring($end + "# END DHD-ENROLL".Length)
    Set-Content -LiteralPath $SshdConfig -Value $next -Encoding ascii
    & sshd -t -f $SshdConfig
    if ($LASTEXITCODE -ne 0) {
      Copy-Item -LiteralPath $backup -Destination $SshdConfig -Force
      throw "sshd -t failed. Restored $backup. sshd was not restarted."
    }
    Restart-Service sshd
  }
}

foreach ($name in @("DHD enroll LAN 3845", "DHD enroll ZeroTier 3845")) {
  Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue | Remove-NetFirewallRule
}

$env:DHD_CONNECTIVITY_PATH = $ConnectivityPath
& node (Join-Path $PSScriptRoot "enrollment-setup.mjs") --disable-listener
Write-Host "Enrollment disabled. Restart DarkHelpDesk. dashboard.json was not modified."
