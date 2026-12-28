import { clampSplitRatio, SPLIT_DEFAULT } from "./desktopView";

export type ToolsDockMode = "logs" | "console" | "both";

export const TOOLS_DOCK_MODES: { id: ToolsDockMode; label: string }[] = [
  { id: "logs", label: "Live Logs" },
  { id: "console", label: "Console" },
  { id: "both", label: "Both" },
];

export const TOOLS_DOCK_MODE_KEY = "dhd.toolsDockMode";
export const TOOLS_DOCK_HEIGHT_KEY = "dhd.toolsDockHeight";
export const TOOLS_DOCK_PENDING_KEY = "dhd.toolsDockPending";
export const TOOLS_DOCK_OPEN_KEY = "dhd.toolsDockOpen";
export const TOOLS_DOCK_HEIGHT_MIN = 0.22;
export const TOOLS_DOCK_HEIGHT_MAX = 0.82;
export const TOOLS_DOCK_HEIGHT_DEFAULT = 0.42;
export const TOOLS_DOCK_HEIGHT_DEFAULT_MOBILE = 0.62;
export const TOOLS_DOCK_SPLIT_DEFAULT = SPLIT_DEFAULT;

export function isToolsDockMode(value: string | null | undefined): value is ToolsDockMode {
  return value === "logs" || value === "console" || value === "both";
}

export function dockModeFromPath(pathname: string): ToolsDockMode | null {
  if (pathname === "/console") return "console";
  if (pathname === "/logs") return "logs";
  return null;
}

export function clampDockHeight(ratio: number): number {
  if (!Number.isFinite(ratio)) return TOOLS_DOCK_HEIGHT_DEFAULT;
  return Math.min(TOOLS_DOCK_HEIGHT_MAX, Math.max(TOOLS_DOCK_HEIGHT_MIN, ratio));
}

export function clampDockSplit(ratio: number): number {
  return clampSplitRatio(ratio);
}

export function readToolsDockMode(storage: Pick<Storage, "getItem"> = localStorage): ToolsDockMode {
  try {
    const value = storage.getItem(TOOLS_DOCK_MODE_KEY);
    return isToolsDockMode(value) ? value : "logs";
  } catch {
    return "logs";
  }
}

export function writeToolsDockMode(mode: ToolsDockMode, storage: Pick<Storage, "setItem"> = localStorage): void {
  try {
    storage.setItem(TOOLS_DOCK_MODE_KEY, mode);
  } catch {
    // Ignore private-mode storage failures.
  }
}

export function defaultDockHeight(viewportWidth = typeof window === "undefined" ? 1024 : window.innerWidth): number {
  return viewportWidth < 768 ? TOOLS_DOCK_HEIGHT_DEFAULT_MOBILE : TOOLS_DOCK_HEIGHT_DEFAULT;
}

export function readToolsDockHeight(storage: Pick<Storage, "getItem"> = localStorage): number {
  try {
    const raw = storage.getItem(TOOLS_DOCK_HEIGHT_KEY);
    if (!raw) return defaultDockHeight();
    return clampDockHeight(Number(raw));
  } catch {
    return defaultDockHeight();
  }
}

export function writeToolsDockHeight(ratio: number, storage: Pick<Storage, "setItem"> = localStorage): number {
  const next = clampDockHeight(ratio);
  try {
    storage.setItem(TOOLS_DOCK_HEIGHT_KEY, String(next));
  } catch {
    // Ignore private-mode storage failures.
  }
  return next;
}

export function readToolsDockOpen(storage: Pick<Storage, "getItem"> = sessionStorage): boolean {
  try {
    return storage.getItem(TOOLS_DOCK_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeToolsDockOpen(open: boolean, storage: Pick<Storage, "setItem" | "removeItem"> = sessionStorage): void {
  try {
    if (open) storage.setItem(TOOLS_DOCK_OPEN_KEY, "1");
    else storage.removeItem(TOOLS_DOCK_OPEN_KEY);
  } catch {
    // Ignore private-mode storage failures.
  }
}

export function peekPendingToolsDock(storage: Pick<Storage, "getItem"> = sessionStorage): ToolsDockMode | null {
  try {
    const value = storage.getItem(TOOLS_DOCK_PENDING_KEY);
    return isToolsDockMode(value) ? value : null;
  } catch {
    return null;
  }
}

export function writePendingToolsDock(mode: ToolsDockMode, storage: Pick<Storage, "setItem"> = sessionStorage): void {
  try {
    storage.setItem(TOOLS_DOCK_PENDING_KEY, mode);
  } catch {
    // Ignore private-mode storage failures.
  }
}

export function consumePendingToolsDock(
  storage: Pick<Storage, "getItem" | "removeItem"> = sessionStorage,
): ToolsDockMode | null {
  const pending = peekPendingToolsDock(storage);
  try {
    storage.removeItem(TOOLS_DOCK_PENDING_KEY);
  } catch {
    // Ignore private-mode storage failures.
  }
  return pending;
}

export function toolsDockShowsConsole(mode: ToolsDockMode): boolean {
  return mode === "console" || mode === "both";
}

export function toolsDockShowsLogs(mode: ToolsDockMode): boolean {
  return mode === "logs" || mode === "both";
}
