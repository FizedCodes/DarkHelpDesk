export interface ActionPreset {
  id: string;
  name: string;
  description: string;
  script: string;
}

export const ACTION_PRESETS: ActionPreset[] = [
  {
    id: "flush-dns-winsock",
    name: "Flush DNS & Winsock Reset",
    description: "Clears the DNS resolver cache and resets Winsock. A reboot is usually required after Winsock reset.",
    script: `
Write-Host "Step 1/2: Flushing DNS cache..."
ipconfig /flushdns
Write-Host "Step 2/2: Resetting Winsock catalog..."
netsh winsock reset
Write-Host "Winsock reset requested. Reboot this PC when convenient."
`.trim(),
  },
  {
    id: "restart-audio",
    name: "Restart Windows Audio",
    description: "Restarts Audiosrv and AudioEndpointBuilder.",
    script: `
Write-Host "Restarting Windows Audio services..."
Restart-Service -Name AudioEndpointBuilder -Force -ErrorAction Continue
Restart-Service -Name Audiosrv -Force -ErrorAction Continue
Get-Service -Name Audiosrv, AudioEndpointBuilder | Format-Table -AutoSize
Write-Host "Audio services restart finished."
`.trim(),
  },
  {
    id: "sfc-verify",
    name: "Check System Files (sfc /verifyonly)",
    description: "Runs System File Checker in verify-only mode. Does not repair files.",
    script: `
Write-Host "Running sfc /verifyonly. This can take several minutes..."
sfc /verifyonly
Write-Host "SFC verify finished. Review the output above."
`.trim(),
  },
  {
    id: "clear-user-temp",
    name: "Clear User Temp",
    description: "Deletes files in the current user's TEMP folder. Locked files are skipped.",
    script: `
Write-Host "Clearing user temp folder: $env:TEMP"
Get-ChildItem -LiteralPath $env:TEMP -Force -ErrorAction SilentlyContinue | ForEach-Object {
  try {
    Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction Stop
    Write-Host ("Removed " + $_.Name)
  } catch {
    Write-Host ("Skipped " + $_.Name + " (" + $_.Exception.Message + ")")
  }
}
Write-Host "User temp cleanup finished."
`.trim(),
  },
];

export function getPreset(id: string): ActionPreset | undefined {
  return ACTION_PRESETS.find((preset) => preset.id === id);
}
