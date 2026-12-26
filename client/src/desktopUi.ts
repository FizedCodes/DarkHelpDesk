export function monitorPickerVisible(options: {
  online: boolean;
  live: boolean;
  connecting: boolean;
  monitorCount: number;
}): boolean {
  return options.monitorCount > 0 || options.live || options.connecting || options.online;
}

export function canRefreshDisplays(options: { online: boolean; live: boolean; connecting: boolean }): boolean {
  return options.online || options.live || options.connecting;
}

export const SIDEBAR_STORAGE_KEY = "dhd.sidebarCollapsed";

export function readSidebarCollapsed(storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage): boolean {
  return storage?.getItem(SIDEBAR_STORAGE_KEY) === "1";
}

export function writeSidebarCollapsed(collapsed: boolean, storage: Pick<Storage, "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage): void {
  storage?.setItem(SIDEBAR_STORAGE_KEY, collapsed ? "1" : "0");
}

export function formatLiveStats(fps: number, mbps: number, codec = "JPEG"): string {
  return `${Math.max(0, Math.round(fps))} FPS · ${mbps.toFixed(1)} Mbps · ${codec}`;
}

export function webrtcViewerUsesCrop(engine: "webrtc" | "vnc"): boolean {
  return engine === "vnc";
}

export const VIEWER_CANVAS_CLASS = "h-full w-full object-contain object-top";

export const MIXER_HOLD_MS = 1500;

export function sideBySideTileSource(engine: "webrtc" | "vnc"): "canvas" | "vnc" {
  return engine === "webrtc" ? "canvas" : "vnc";
}

export function holdMixerControls(holds: Record<string, number>, keys: string[], now = Date.now(), holdMs = MIXER_HOLD_MS): Record<string, number> {
  const next = { ...holds };
  for (const key of keys) next[key] = now + holdMs;
  return next;
}

export function mixerControlHeld(holds: Record<string, number>, key: string, now = Date.now()): boolean {
  return (holds[key] ?? 0) > now;
}
