import { withHostParam } from "./hostQuery";
import type { ToolsDockMode } from "./toolsDock";

export const MOBILE_SHELL_MAX_PX = 767;
export const MOBILE_LANDSCAPE_MAX_HEIGHT_PX = 500;
export const MOBILE_SHELL_MEDIA_QUERY = "(max-width: 767px), ((max-height: 500px) and (pointer: coarse))";
export const MOBILE_LANDSCAPE_MEDIA_QUERY = "(max-height: 500px) and (orientation: landscape) and (pointer: coarse)";
export const MOBILE_HUB_TAB_KEY = "dhd.mobileHubTab";
export const MOBILE_CONSOLE_MODE_KEY = "dhd.mobileConsoleMode";

export type MobileHubTab = "fixes" | "desktop" | "console" | "tools";
export type MobileScreen = "fleet" | "hub";

export const MOBILE_HUB_TABS: { id: MobileHubTab; label: string }[] = [
  { id: "fixes", label: "Fixes" },
  { id: "desktop", label: "Desktop" },
  { id: "console", label: "Console" },
  { id: "tools", label: "Tools" },
];

export const MOBILE_TOOL_PATHS = ["/files", "/processes", "/network", "/tunnel", "/archives", "/settings"] as const;

export function isMobileShellWidth(width: number): boolean {
  return Number.isFinite(width) && width > 0 && width < 768;
}

export function isCoarsePointer(pointer: string | null | undefined): boolean {
  return pointer === "coarse";
}

export function isMobileViewport(options: {
  width: number;
  height: number;
  pointer?: string | null;
  pointerCoarse?: boolean;
}): boolean {
  if (isMobileShellWidth(options.width)) return true;
  const coarse = options.pointerCoarse ?? isCoarsePointer(options.pointer);
  return Boolean(coarse) && Number.isFinite(options.height) && options.height > 0 && options.height <= MOBILE_LANDSCAPE_MAX_HEIGHT_PX;
}

export function isMobileLandscapeViewport(options: {
  width: number;
  height: number;
  pointer?: string | null;
  pointerCoarse?: boolean;
  orientation?: string | null;
}): boolean {
  const coarse = options.pointerCoarse ?? isCoarsePointer(options.pointer);
  if (!coarse) return false;
  if (!Number.isFinite(options.height) || options.height <= 0 || options.height > MOBILE_LANDSCAPE_MAX_HEIGHT_PX) return false;
  if (options.orientation === "landscape") return true;
  if (options.orientation === "portrait") return false;
  return Number.isFinite(options.width) && options.width > options.height;
}

export function readViewportPointer(win: Pick<Window, "matchMedia"> | undefined = typeof window === "undefined" ? undefined : window): string {
  if (!win?.matchMedia) return "fine";
  try {
    return win.matchMedia("(pointer: coarse)").matches ? "coarse" : "fine";
  } catch {
    return "fine";
  }
}

export function readIsMobileViewport(
  win: Pick<Window, "innerWidth" | "innerHeight" | "matchMedia"> | undefined = typeof window === "undefined" ? undefined : window,
): boolean {
  if (!win) return false;
  return isMobileViewport({
    width: win.innerWidth,
    height: win.innerHeight,
    pointer: readViewportPointer(win),
  });
}

export function readIsMobileLandscape(
  win: (Pick<Window, "innerWidth" | "innerHeight" | "matchMedia"> & { screen?: { orientation?: { type?: string } } }) | undefined = typeof window ===
  "undefined"
    ? undefined
    : window,
): boolean {
  if (!win) return false;
  const orientationType = win.screen?.orientation?.type ?? "";
  const orientation = orientationType.startsWith("landscape") ? "landscape" : orientationType.startsWith("portrait") ? "portrait" : null;
  return isMobileLandscapeViewport({
    width: win.innerWidth,
    height: win.innerHeight,
    pointer: readViewportPointer(win),
    orientation,
  });
}

export function readMobileShellWidth(viewportWidth = typeof window === "undefined" ? 1024 : window.innerWidth): boolean {
  if (typeof window !== "undefined" && viewportWidth === window.innerWidth) return readIsMobileViewport(window);
  return isMobileShellWidth(viewportWidth);
}

export function isMobileHubTab(value: string | null | undefined): value is MobileHubTab {
  return value === "fixes" || value === "desktop" || value === "console" || value === "tools";
}

export function isMobileToolPath(pathname: string): boolean {
  return (MOBILE_TOOL_PATHS as readonly string[]).includes(pathname);
}

export function readQueryHost(search: string): string {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  return params.get("host") ?? "";
}

export function readQueryTab(search: string): string {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  return params.get("tab") ?? "";
}

export function mobileScreenFromLocation(pathname: string, search: string): MobileScreen {
  if (pathname === "/" && !readQueryHost(search) && !readQueryTab(search)) return "fleet";
  return "hub";
}

export function shouldAutoWriteHostQuery(options: { mobile: boolean; pathname: string; queryHost: string; queryTab?: string }): boolean {
  if (!options.mobile) return true;
  if (options.pathname === "/" && !options.queryHost && !options.queryTab) return false;
  return true;
}

export function readMobileHubTab(storage: Pick<Storage, "getItem"> = localStorage): MobileHubTab {
  try {
    const value = storage.getItem(MOBILE_HUB_TAB_KEY);
    return isMobileHubTab(value) ? value : "fixes";
  } catch {
    return "fixes";
  }
}

export function writeMobileHubTab(tab: MobileHubTab, storage: Pick<Storage, "setItem"> = localStorage): void {
  try {
    storage.setItem(MOBILE_HUB_TAB_KEY, tab);
  } catch {
    // Ignore private-mode storage failures.
  }
}

export function mobileHubTabFromLocation(
  pathname: string,
  search: string,
  lastTab: MobileHubTab = "fixes",
): MobileHubTab {
  if (pathname === "/desktop") return "desktop";
  if (pathname === "/console" || pathname === "/logs") return "console";
  if (isMobileToolPath(pathname)) return "tools";
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const tab = params.get("tab");
  if (isMobileHubTab(tab)) return tab;
  return lastTab;
}

export function mobileHubHref(hostId: string, tab: MobileHubTab, extra?: Record<string, string>): string {
  if (tab === "desktop") return withHostParam("/desktop", hostId, extra);
  return withHostParam("/", hostId, { tab, ...extra });
}

export function mobileFleetHref(): string {
  return "/";
}

export function mobileConsoleModeFromLocation(pathname: string, search: string, fallback: ToolsDockMode = "console"): ToolsDockMode {
  if (pathname === "/logs") return "logs";
  if (pathname === "/console") return "console";
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const mode = params.get("consoleMode");
  if (mode === "logs" || mode === "console" || mode === "both") return mode;
  return fallback;
}

export function readMobileConsoleMode(storage: Pick<Storage, "getItem"> = localStorage): ToolsDockMode {
  try {
    const value = storage.getItem(MOBILE_CONSOLE_MODE_KEY);
    if (value === "logs" || value === "console" || value === "both") return value;
    return "console";
  } catch {
    return "console";
  }
}

export function writeMobileConsoleMode(mode: ToolsDockMode, storage: Pick<Storage, "setItem"> = localStorage): void {
  try {
    storage.setItem(MOBILE_CONSOLE_MODE_KEY, mode);
  } catch {
    // Ignore private-mode storage failures.
  }
}

export function mobileDrillHref(hostId: string, lastTab: MobileHubTab = readMobileHubTab()): string {
  return mobileHubHref(hostId, lastTab);
}

export function jobStatusLabel(state: "running" | "succeeded" | "failed" | undefined): "Running" | "Succeeded" | "Failed" {
  if (state === "succeeded") return "Succeeded";
  if (state === "failed") return "Failed";
  return "Running";
}
