export const PLACES_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
function Emit-Pin([string]$Label, [string]$Path) {
  if ($Path -and (Test-Path -LiteralPath $Path)) { Write-Output ("PIN=" + $Label + "|" + $Path) }
}
Emit-Pin 'Desktop' ([Environment]::GetFolderPath('Desktop'))
Emit-Pin 'Downloads' (Join-Path $env:USERPROFILE 'Downloads')
Emit-Pin 'Documents' ([Environment]::GetFolderPath('MyDocuments'))
Emit-Pin 'AppData\\Local' $env:LOCALAPPDATA
Emit-Pin 'Temp' $env:TEMP
Emit-Pin 'C:\\ProgramData' 'C:\\ProgramData'
$oneDrive = $env:OneDrive
if (-not $oneDrive) { $oneDrive = Join-Path $env:USERPROFILE 'OneDrive' }
Emit-Pin 'OneDrive' $oneDrive
Get-PSDrive -PSProvider FileSystem | ForEach-Object {
  $root = $_.Root
  if (-not $root) { $root = ($_.Name + ':\\') }
  $free = [int64]($_.Free)
  $used = [int64]($_.Used)
  $total = $free + $used
  Write-Output ("DRIVE=" + $root + "|" + $free + "|" + $total + "|" + $_.Description)
}
`.trim();

export interface FilePin {
  label: string;
  path: string;
}

export interface FileDrive {
  path: string;
  freeBytes: number;
  totalBytes: number;
  description: string;
}

export function parsePlacesOutput(stdout: string): { pins: FilePin[]; drives: FileDrive[] } {
  const pins: FilePin[] = [];
  const drives: FileDrive[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("PIN=")) {
      const [, rest] = line.split("PIN=");
      const [label, ...pathParts] = rest.split("|");
      const pinPath = pathParts.join("|").trim();
      if (label && pinPath) pins.push({ label: label.trim(), path: pinPath });
    }
    if (line.startsWith("DRIVE=")) {
      const [, rest] = line.split("DRIVE=");
      const [drivePath, free, total, ...desc] = rest.split("|");
      if (!drivePath) continue;
      drives.push({
        path: drivePath.endsWith("\\") ? drivePath : `${drivePath}\\`,
        freeBytes: Number(free) || 0,
        totalBytes: Number(total) || 0,
        description: desc.join("|").trim(),
      });
    }
  }
  return { pins, drives };
}
