/**
 * PowerShell building blocks for one-shot interactive scheduled tasks that must
 * never show a window on the friend's desktop.
 *
 * `powershell.exe -WindowStyle Hidden` still flashes a console for a split second
 * because the console is created before PowerShell can hide it. A GUI-subsystem
 * host (wscript.exe running a one-line VBS with window style 0) never creates a
 * console at all. When Windows Script Host is disabled by policy or VBScript has
 * been removed (it shows an error dialog in those cases), fall back to
 * `conhost.exe --headless`, which also never creates a visible console.
 */
export function hiddenPowerShellActionPs(workDirVar: string, payloadPathVar: string): string {
  return `
$psArgs = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + ${payloadPathVar} + '"'
$wscript = Join-Path $env:WINDIR 'System32\\wscript.exe'
$vbscriptDll = Join-Path $env:WINDIR 'System32\\vbscript.dll'
$wshEnabled = $true
foreach ($wshKey in @('HKLM:\\SOFTWARE\\Microsoft\\Windows Script Host\\Settings', 'HKCU:\\SOFTWARE\\Microsoft\\Windows Script Host\\Settings')) {
  $wshValue = (Get-ItemProperty -Path $wshKey -Name 'Enabled' -ErrorAction SilentlyContinue).Enabled
  if ($null -ne $wshValue -and "$wshValue" -eq '0') { $wshEnabled = $false }
}
if ($wshEnabled -and (Test-Path $wscript) -and (Test-Path $vbscriptDll)) {
  $vbsPath = Join-Path ${workDirVar} 'launch.vbs'
  ('CreateObject("WScript.Shell").Run "powershell.exe ' + $psArgs.Replace('"', '""') + '", 0, True') | Set-Content -Path $vbsPath -Encoding ASCII
  $action = New-ScheduledTaskAction -Execute $wscript -Argument ('//B //Nologo "' + $vbsPath + '"')
} else {
  $action = New-ScheduledTaskAction -Execute (Join-Path $env:WINDIR 'System32\\conhost.exe') -Argument ('--headless powershell.exe ' + $psArgs)
}
`.trim();
}

/** Task settings shared by silent one-shot tasks: runs on battery, hidden, hard time limit. */
export function oneShotTaskSettingsPs(limitMinutes: number, hidden: boolean): string {
  return `$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes ${limitMinutes}) -MultipleInstances IgnoreNew${hidden ? " -Hidden" : ""}`;
}

/** Stops (if still running) and deletes a one-shot task, then removes its work folder. */
export function oneShotTaskCleanupPs(taskName: string, workDir: string): string {
  return `
$ErrorActionPreference = 'Continue'
Stop-ScheduledTask -TaskName '${taskName}' -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName '${taskName}' -Confirm:$false -ErrorAction SilentlyContinue
schtasks.exe /Delete /TN '${taskName}' /F 2>$null | Out-Null
Get-CimInstance -ClassName Win32_Process -Filter "Name='powershell.exe' OR Name='wscript.exe' OR Name='conhost.exe'" -OperationTimeoutSec 5 -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${workDir}', [StringComparison]::OrdinalIgnoreCase) -ge 0 } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
for ($i = 0; $i -lt 5 -and (Test-Path '${workDir}'); $i++) {
  Remove-Item -Recurse -Force '${workDir}' -ErrorAction SilentlyContinue
  if (Test-Path '${workDir}') { Start-Sleep -Milliseconds 300 }
}
`.trim();
}
