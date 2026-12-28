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
  total: number;
  scanned: number;
  current: string | null;
  percent: number;
  startedAt: string;
}

export function folderScanScript(remotePath: string): string {
  const target = normalizeRemotePath(remotePath).replace(/'/g, "''");
  return `
$ErrorActionPreference = 'Continue'
try { (Get-Process -Id $PID).PriorityClass = 'BelowNormal' } catch {}
$root = '${target}'
$children = @(Get-ChildItem -LiteralPath $root -Force -ErrorAction SilentlyContinue)
Write-Output ("SCAN_START|" + $root)
Write-Output ("SCAN_TOTAL|" + $children.Count)
$index = 0
foreach ($child in $children) {
  $index += 1
  Write-Output ("SCAN_CURRENT|" + $index + "|" + $children.Count + "|" + $child.Name)
  $bytes = [int64]0
  if ($child.PSIsContainer) {
    try {
      $sum = (Get-ChildItem -LiteralPath $child.FullName -Recurse -Force -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
      if ($sum) { $bytes = [int64]$sum }
    } catch {}
    Write-Output ("ITEM|" + $child.Name + "|" + $bytes + "|dir")
  } else {
    Write-Output ("ITEM|" + $child.Name + "|" + ([int64]$child.Length) + "|file")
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
$labels = @(
  "Downloads",
  "Temp",
  "Windows Temp",
  "AppData Local",
  "AppData Roaming",
  "Windows SoftwareDistribution",
  "CrashDumps",
  "Recycle Bin"
)
Write-Output "SCAN_START|bloat"
Write-Output "SCAN_TOTAL|12"
$script:bloatIndex = 0
function Next-Bloat([string]$Label) {
  $script:bloatIndex += 1
  Write-Output ("SCAN_CURRENT|" + $script:bloatIndex + "|12|" + $Label)
}
Next-Bloat "Downloads"; Measure-Path "Downloads" (Join-Path $env:USERPROFILE "Downloads")
Next-Bloat "Temp"; Measure-Path "Temp" $env:TEMP
Next-Bloat "Windows Temp"; Measure-Path "Windows Temp" "C:\\Windows\\Temp"
Next-Bloat "AppData Local"; Measure-Path "AppData Local" $env:LOCALAPPDATA
Next-Bloat "AppData Roaming"; Measure-Path "AppData Roaming" $env:APPDATA
Next-Bloat "Windows SoftwareDistribution"; Measure-Path "Windows SoftwareDistribution" "C:\\Windows\\SoftwareDistribution"
Next-Bloat "CrashDumps"; Measure-Path "CrashDumps" (Join-Path $env:LOCALAPPDATA "CrashDumps")
Next-Bloat "Recycle Bin"; Measure-Path "Recycle Bin" ('C:\\' + '$Recycle.Bin')
$pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
$gameRoots = @(
  (Join-Path $env:USERPROFILE "Saved Games"),
  "C:\\XboxGames",
  (Join-Path $env:ProgramFiles "Epic Games"),
  (Join-Path $pf86 "Steam\\steamapps")
)
foreach ($game in $gameRoots) {
  Next-Bloat ("Game: " + $game)
  Measure-Path ("Game: " + $game) $game
}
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

export function parseScanProgress(line: string): { total?: number; scanned?: number; current?: string } | null {
  if (line.startsWith("SCAN_TOTAL|")) {
    const total = Number(line.slice("SCAN_TOTAL|".length));
    return Number.isFinite(total) ? { total } : null;
  }
  if (line.startsWith("SCAN_CURRENT|")) {
    const parts = line.split("|");
    const scanned = Number(parts[1]);
    const total = Number(parts[2]);
    const current = parts.slice(3).join("|");
    if (!Number.isFinite(scanned)) return null;
    return {
      scanned,
      total: Number.isFinite(total) ? total : undefined,
      current: current || undefined,
    };
  }
  return null;
}

const MAX_FINISHED_SCANS = 20;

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
      total: 0,
      scanned: 0,
      current: null,
      percent: 0,
      startedAt: new Date().toISOString(),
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

  applyProgress(id: string, progress: { total?: number; scanned?: number; current?: string }): void {
    const scan = this.scans.get(id);
    if (!scan || scan.status !== "running") return;
    if (progress.total !== undefined) scan.total = progress.total;
    if (progress.scanned !== undefined) scan.scanned = progress.scanned;
    if (progress.current !== undefined) scan.current = progress.current;
    scan.percent = scan.total > 0 ? Math.min(100, Math.round((scan.scanned / scan.total) * 100)) : 0;
    this.emit(scan);
  }

  addItem(id: string, item: SizeScanItem): void {
    const scan = this.scans.get(id);
    if (!scan || scan.status !== "running") return;
    scan.items.push(item);
    scan.items.sort((a, b) => b.bytes - a.bytes);
    if (scan.scanned < scan.items.length) scan.scanned = scan.items.length;
    if (scan.total > 0) scan.percent = Math.min(100, Math.round((scan.scanned / scan.total) * 100));
    this.emit(scan);
  }

  finish(id: string, status: SizeScanState["status"], error: string | null = null): void {
    const scan = this.scans.get(id);
    if (!scan) return;
    scan.status = status;
    scan.error = error;
    if (status === "done") {
      scan.percent = 100;
      scan.current = null;
    }
    this.channels.delete(id);
    this.emit(scan);
    this.pruneFinished();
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
    this.pruneFinished();
    return scan;
  }

  subscribe(id: string, listener: (scan: SizeScanState) => void): () => void {
    const set = this.listeners.get(id) ?? new Set();
    set.add(listener);
    this.listeners.set(id, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(id);
    };
  }

  private pruneFinished(): void {
    const finished = [...this.scans.values()]
      .filter((scan) => scan.status !== "running")
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    while (finished.length > MAX_FINISHED_SCANS) {
      const oldest = finished.shift();
      if (!oldest) break;
      this.scans.delete(oldest.id);
      this.listeners.delete(oldest.id);
      this.channels.delete(oldest.id);
    }
  }

  private emit(scan: SizeScanState): void {
    const set = this.listeners.get(scan.id);
    if (!set) return;
    for (const listener of set) listener(scan);
  }
}

export function scanCommand(script: string): RemoteCommand {
  return powershellCommand(script, { watchdogMs: 610_000 });
}
