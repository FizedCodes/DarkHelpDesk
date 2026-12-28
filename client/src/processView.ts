import type { ProcessInfo } from "./types";

export type ProcessSortKey = "name" | "pid" | "cpu" | "ram" | "gpu" | "io";
export type SortDirection = "asc" | "desc";
export type ProcessScope = "user" | "all";

export function filterProcesses(processes: ProcessInfo[], query: string, scope: ProcessScope): ProcessInfo[] {
  const q = query.trim().toLowerCase();
  return processes.filter((proc) => {
    if (scope === "user" && proc.isSystem) return false;
    if (!q) return true;
    return proc.name.toLowerCase().includes(q) || String(proc.pid) === q || String(proc.pid).startsWith(q) || (proc.path ?? "").toLowerCase().includes(q);
  });
}

function sortValue(proc: ProcessInfo, key: ProcessSortKey): number | string {
  switch (key) {
    case "name":
      return proc.name.toLowerCase();
    case "pid":
      return proc.pid;
    case "cpu":
      return proc.cpuPercent ?? -1;
    case "ram":
      return proc.ramMb;
    case "gpu":
      return proc.gpuPercent ?? -1;
    case "io":
      return proc.ioBytesPerSec ?? -1;
  }
}

export function sortProcesses(processes: ProcessInfo[], key: ProcessSortKey, direction: SortDirection): ProcessInfo[] {
  const factor = direction === "asc" ? 1 : -1;
  return [...processes].sort((a, b) => {
    const av = sortValue(a, key);
    const bv = sortValue(b, key);
    const cmp = typeof av === "string" && typeof bv === "string" ? av.localeCompare(bv) : Number(av) - Number(bv);
    return cmp * factor || a.pid - b.pid;
  });
}

export function defaultDirection(key: ProcessSortKey): SortDirection {
  return key === "name" || key === "pid" ? "asc" : "desc";
}

export function formatRate(bytesPerSec: number | null): string {
  if (bytesPerSec === null) return "—";
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  return `${bytesPerSec} B/s`;
}

export function formatPercent(value: number | null, fallback = "N/A"): string {
  if (value === null) return fallback;
  return `${value.toFixed(1)}%`;
}

export function formatRam(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;
}
