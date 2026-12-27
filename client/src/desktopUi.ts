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

export function sideBySideLayoutVisible(options: {
  sideBySide: boolean;
  status: string;
  hasFrame: boolean;
}): boolean {
  if (!options.sideBySide || !options.hasFrame) return false;
  return options.status === "Live" || options.status === "Stalled" || options.status === "Disconnected";
}

export function nativeCanvasHidden(options: { sideBySide: boolean; showPreview: boolean }): boolean {
  return options.sideBySide || options.showPreview;
}

export function holdMixerControls(holds: Record<string, number>, keys: string[], now = Date.now(), holdMs = MIXER_HOLD_MS): Record<string, number> {
  const next = { ...holds };
  for (const key of keys) next[key] = now + holdMs;
  return next;
}

export function mixerControlHeld(holds: Record<string, number>, key: string, now = Date.now()): boolean {
  return (holds[key] ?? 0) > now;
}

export interface MixerDeltaSession {
  pid: number;
  volume: number;
  muted: boolean;
}

export interface MixerDeltaState {
  master: number;
  muted: boolean;
  captureMic: boolean;
  micVolume: number;
  micBoost?: boolean;
  micDevice: string;
  outputDevice: string;
  sessions: MixerDeltaSession[];
}

export function mixerDeltaMessages(prev: MixerDeltaState, next: MixerDeltaState): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  if (next.master !== prev.master || next.muted !== prev.muted) {
    messages.push({ type: "mixer-master", master: next.master, muted: next.muted });
  }
  if (
    next.captureMic !== prev.captureMic ||
    next.micVolume !== prev.micVolume ||
    next.micDevice !== prev.micDevice ||
    Boolean(next.micBoost) !== Boolean(prev.micBoost)
  ) {
    messages.push({
      type: "mixer-mic",
      captureMic: next.captureMic,
      micVolume: next.micVolume,
      micDevice: next.micDevice,
      micBoost: Boolean(next.micBoost),
    });
  }
  if (next.outputDevice !== prev.outputDevice) {
    messages.push({ type: "mixer-output", outputDevice: next.outputDevice });
  }
  const previous = new Map(prev.sessions.map((session) => [session.pid, session]));
  for (const session of next.sessions) {
    const before = previous.get(session.pid);
    if (!before || before.volume !== session.volume || before.muted !== session.muted) {
      messages.push({ type: "mixer-app", pid: session.pid, volume: session.volume, muted: session.muted });
    }
  }
  return messages;
}

export type WebrtcJsonKind = "mixer" | "mixer-warning" | "fatal-error" | "heartbeat" | "codec" | "other";

export function classifyWebrtcJson(payload: { type?: string; error?: string }): WebrtcJsonKind {
  if (payload.type === "mixer-error") return "mixer-warning";
  if (payload.type === "mixer") return payload.error ? "mixer-warning" : "mixer";
  if (payload.type === "error" && payload.error) return "fatal-error";
  if (payload.type === "pong" || payload.type === "codec") return payload.type === "codec" ? "codec" : "heartbeat";
  return "other";
}

export function mixerWarningText(payload: { type?: string; error?: string }): string | null {
  if ((payload.type === "mixer-error" || payload.type === "mixer") && payload.error) return payload.error;
  return null;
}
