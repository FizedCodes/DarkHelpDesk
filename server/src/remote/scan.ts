import crypto from "node:crypto";
import type { Client, ClientChannel } from "ssh2";
import { powershellCommand, type RemoteCommand } from "../ssh/client.js";
import { normalizeRemotePath } from "./winpath.js";

export interface SizeScanItem {
  name: string;
  path: string;
  bytes: number;
  kind: "dir" | "file";
}

export interface SizeScanState {
  id: string;
  hostId: string;
  path: string;
  status: "running" | "done" | "cancelled" | "failed";
  items: SizeScanItem[];
  error: string | null;
}

export function folderScanScript(remotePath: string): string {
  const target = normalizeRemotePath(remotePath).replace(/'/g, "''");
  return `
$ErrorActionPreference = 'Continue'
try { (Get-Process -Id $PID).PriorityClass = 'BelowNormal' } catch {}
$root = '${target}'
Write-Output ("SCAN_START|" + $root)
Get-ChildItem -LiteralPath $root -Force -ErrorAction SilentlyContinue | ForEach-Object {
  $bytes = [int64]0
  if ($_.PSIsContainer) {
    try {
      $sum = (Get-ChildItem -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
      if ($sum) { $bytes = [int64]$sum }
    } catch {}
    Write-Output ("ITEM|" + $_.Name + "|" + $bytes + "|dir")
  } else {
    Write-Output ("ITEM|" + $_.Name + "|" + ([int64]$_.Length) + "|file")
  }
}
Write-Output "SCAN_END"
`.trim();
}

export function bloatCheckScript(): string {
  return `
$ErrorActionPreference = 'Continue'
try { (Get-Process -Id $PID).PriorityClass = 'BelowNormal' } catch {}
function Measure-Path([string]$Label, [string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) {
    Write-Output ("ITEM|" + $Label + "|0|missing")
    return
  }
  $bytes = [int64]0
  try {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($item.PSIsContainer) {
      $sum = (Get-ChildItem -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
      if ($sum) { $bytes = [int64]$sum }
    } else {
      $bytes = [int64]$item.Length
    }
  } catch {}
  Write-Output ("ITEM|" + $Label + "|" + $bytes + "|dir")
}
Write-Output "SCAN_START|bloat"
Measure-Path "Downloads" (Join-Path $env:USERPROFILE "Downloads")
Measure-Path "Temp" $env:TEMP
Measure-Path "Windows Temp" "C:\\Windows\\Temp"
Measure-Path "AppData Local" $env:LOCALAPPDATA
Measure-Path "AppData Roaming" $env:APPDATA
Measure-Path "Windows SoftwareDistribution" "C:\\Windows\\SoftwareDistribution"
Measure-Path "CrashDumps" (Join-Path $env:LOCALAPPDATA "CrashDumps")
Measure-Path "Recycle Bin" ('C:\' + '$Recycle.Bin')
$pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
$gameRoots = @(
  (Join-Path $env:USERPROFILE "Saved Games"),
  "C:\\XboxGames",
  (Join-Path $env:ProgramFiles "Epic Games"),
  (Join-Path $pf86 "Steam\\steamapps")
)
foreach ($game in $gameRoots) { Measure-Path ("Game: " + $game) $game }
Write-Output "SCAN_END"
`.trim();
}

export function parseScanLine(line: string, basePath: string): SizeScanItem | null {
  if (!line.startsWith("ITEM|")) return null;
  const parts = line.split("|");
  if (parts.length < 4) return null;
  const name = parts[1];
  const bytes = Number(parts[2]);
  const kind = parts[3] === "file" ? "file" : "dir";
  if (!name || !Number.isFinite(bytes)) return null;
  const path = basePath === "bloat" ? name : `${basePath.replace(/\\$/, "")}\\${name}`;
  return { name, path, bytes, kind };
}

export class SizeScanStore {
  private readonly scans = new Map<string, SizeScanState>();
  private readonly channels = new Map<string, { conn: Client; stream?: ClientChannel }>();
  private readonly listeners = new Map<string, Set<(scan: SizeScanState) => void>>();

  create(hostId: string, path: string): SizeScanState {
    const scan: SizeScanState = {
      id: crypto.randomUUID(),
      hostId,
      path,
      status: "running",
      items: [],
      error: null,
    };
    this.scans.set(scan.id, scan);
    return scan;
  }

  get(id: string): SizeScanState | undefined {
    return this.scans.get(id);
  }

  attach(id: string, conn: Client, stream?: ClientChannel): void {
    this.channels.set(id, { conn, stream });
  }

  addItem(id: string, item: SizeScanItem): void {
    const scan = this.scans.get(id);
    if (!scan || scan.status !== "running") return;
    scan.items.push(item);
    scan.items.sort((a, b) => b.bytes - a.bytes);
    this.emit(scan);
  }

  finish(id: string, status: SizeScanState["status"], error: string | null = null): void {
    const scan = this.scans.get(id);
    if (!scan) return;
    scan.status = status;
    scan.error = error;
    this.channels.delete(id);
    this.emit(scan);
  }

  cancel(id: string): SizeScanState | undefined {
    const scan = this.scans.get(id);
    const channel = this.channels.get(id);
    channel?.stream?.close();
    channel?.conn.end();
    if (scan && scan.status === "running") {
      scan.status = "cancelled";
      this.emit(scan);
    }
    this.channels.delete(id);
    return scan;
  }

  subscribe(id: string, listener: (scan: SizeScanState) => void): () => void {
    const set = this.listeners.get(id) ?? new Set();
    set.add(listener);
    this.listeners.set(id, set);
    return () => set.delete(listener);
  }

  private emit(scan: SizeScanState): void {
    const set = this.listeners.get(scan.id);
    if (!set) return;
    for (const listener of set) listener(scan);
  }
}

export function scanCommand(script: string): RemoteCommand {
  return powershellCommand(script);
}
