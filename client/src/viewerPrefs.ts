import { api } from "./api";
import type { MixerSession, MixerState } from "./components/AudioMixer";

export const DEFAULT_DESKTOP_VOLUME = 60;
export const VIEWER_PREFS_STORAGE_PREFIX = "dhd.viewerPrefs.";
export const HANDDEDNESS_STORAGE_KEY = "dhd.mobileHandedness";

export type FitMode = "window" | "width";
export type IsolationMode = "light" | "standard" | "strong";
export type Handedness = "right" | "left";

export interface MixerSessionPref {
  volume: number;
  muted: boolean;
}

export interface MixerPrefs {
  master: number;
  muted: boolean;
  captureMic: boolean;
  micVolume: number;
  micBoost: boolean;
  micAgc: boolean;
  autoDuck: boolean;
  voiceIsolation: boolean;
  voiceIsolationMode: IsolationMode;
  roomBoost: boolean;
  separateMic: boolean;
  noiseAwareAgc: boolean;
  listenMode: "voice" | "room";
  micDevice: string;
  outputDevice: string;
  sessions: Record<string, MixerSessionPref>;
}

export interface HostViewerPrefs {
  mixer?: Partial<MixerPrefs>;
  splitRatio?: number;
  fitMode?: FitMode;
  bottomMargin?: number;
  theaterPlayer?: boolean;
  playerWidth?: number;
  dualWidth?: number;
  desktopAudio?: boolean;
}

export const DEFAULT_MIXER_PREFS: MixerPrefs = {
  master: DEFAULT_DESKTOP_VOLUME,
  muted: false,
  captureMic: true,
  micVolume: 80,
  micBoost: false,
  micAgc: true,
  autoDuck: true,
  voiceIsolation: true,
  voiceIsolationMode: "light",
  roomBoost: false,
  separateMic: false,
  noiseAwareAgc: false,
  listenMode: "voice",
  micDevice: "auto",
  outputDevice: "auto",
  sessions: {},
};

function storageKey(hostId: string): string {
  return `${VIEWER_PREFS_STORAGE_PREFIX}${hostId}`;
}

function clampMaster(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_DESKTOP_VOLUME;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function normalizeIsolationMode(mode: unknown, fallback: IsolationMode = "light"): IsolationMode {
  if (mode === "light" || mode === "standard" || mode === "strong") return mode;
  return fallback;
}

/** Keep every saved mixer field. Light is used only when isolation was never saved. */
export function migrateMixerPrefs(saved?: Partial<MixerPrefs> | null): MixerPrefs {
  const src = saved ?? {};
  const sessions = src.sessions && typeof src.sessions === "object" ? src.sessions : {};
  return {
    master: src.master == null ? DEFAULT_MIXER_PREFS.master : clampMaster(src.master),
    muted: src.muted ?? DEFAULT_MIXER_PREFS.muted,
    captureMic: src.captureMic ?? DEFAULT_MIXER_PREFS.captureMic,
    micVolume: src.micVolume == null ? DEFAULT_MIXER_PREFS.micVolume : Math.max(0, Math.min(300, Math.round(Number(src.micVolume) || 0))),
    micBoost: src.micBoost ?? DEFAULT_MIXER_PREFS.micBoost,
    micAgc: src.micAgc ?? DEFAULT_MIXER_PREFS.micAgc,
    autoDuck: src.autoDuck ?? DEFAULT_MIXER_PREFS.autoDuck,
    voiceIsolation: src.voiceIsolation ?? DEFAULT_MIXER_PREFS.voiceIsolation,
    voiceIsolationMode: src.voiceIsolationMode == null ? "light" : normalizeIsolationMode(src.voiceIsolationMode, "light"),
    roomBoost: false,
    separateMic: false,
    noiseAwareAgc: false,
    listenMode: src.listenMode === "room" ? "room" : "voice",
    micDevice: src.micDevice || "auto",
    outputDevice: src.outputDevice || "auto",
    sessions,
  };
}

export function sessionPrefKey(session: { exe?: string; name?: string; pid?: number }): string {
  const exe = session.exe?.trim();
  if (exe) {
    const base = exe.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? exe;
    return base.toLowerCase();
  }
  const name = session.name?.trim();
  if (name) return name.toLowerCase();
  return String(session.pid ?? "");
}

export function savedSessionPref(
  session: { exe?: string; name?: string; pid?: number },
  prefs?: Partial<MixerPrefs> | null,
): MixerSessionPref | undefined {
  if (!prefs?.sessions) return undefined;
  const key = sessionPrefKey(session);
  return (
    prefs.sessions[key] ??
    (session.exe ? prefs.sessions[session.exe] : undefined) ??
    (session.name ? prefs.sessions[session.name] : undefined) ??
    (session.pid != null ? prefs.sessions[String(session.pid)] : undefined)
  );
}

export function mixerPrefsFromState(state: MixerState, previous?: Partial<MixerPrefs> | null): MixerPrefs {
  const sessions: Record<string, MixerSessionPref> = { ...(previous?.sessions ?? {}) };
  for (const session of state.sessions) {
    sessions[sessionPrefKey(session)] = { volume: session.volume, muted: session.muted };
  }
  return {
    master: clampMaster(state.master),
    muted: Boolean(state.muted),
    captureMic: Boolean(state.captureMic),
    micVolume: Math.max(0, Math.min(300, Math.round(state.micVolume))),
    micBoost: Boolean(state.micBoost),
    micAgc: state.micAgc !== false,
    autoDuck: state.autoDuck !== false,
    voiceIsolation: state.voiceIsolation !== false,
    voiceIsolationMode: normalizeIsolationMode(state.voiceIsolationMode),
    roomBoost: false,
    separateMic: false,
    noiseAwareAgc: false,
    listenMode: state.listenMode === "room" ? "room" : "voice",
    micDevice: state.micDevice || "auto",
    outputDevice: state.outputDevice || "auto",
    sessions,
  };
}

export function applyMixerPrefs(base: MixerState, prefs?: Partial<MixerPrefs> | null): MixerState {
  if (!prefs) {
    return { ...base, master: base.masterTouched ? base.master : DEFAULT_DESKTOP_VOLUME };
  }
  const sessions = base.sessions.map((session) => {
    const saved = savedSessionPref(session, prefs);
    return saved ? { ...session, volume: saved.volume, muted: saved.muted } : session;
  });
  return {
    ...base,
    master: prefs.master == null ? DEFAULT_DESKTOP_VOLUME : clampMaster(prefs.master),
    muted: prefs.muted ?? base.muted,
    captureMic: prefs.captureMic ?? base.captureMic,
    micVolume: prefs.micVolume ?? base.micVolume,
    micBoost: prefs.micBoost ?? base.micBoost,
    micAgc: prefs.micAgc ?? base.micAgc,
    autoDuck: prefs.autoDuck ?? base.autoDuck,
    voiceIsolation: prefs.voiceIsolation ?? base.voiceIsolation,
    voiceIsolationMode: prefs.voiceIsolationMode == null ? normalizeIsolationMode(base.voiceIsolationMode) : normalizeIsolationMode(prefs.voiceIsolationMode),
    roomBoost: false,
    separateMic: false,
    noiseAwareAgc: false,
    listenMode: prefs.listenMode === "room" ? "room" : prefs.listenMode === "voice" ? "voice" : base.listenMode === "room" ? "room" : "voice",
    micDevice: prefs.micDevice ?? base.micDevice,
    outputDevice: prefs.outputDevice ?? base.outputDevice,
    sessions,
    masterTouched: true,
  };
}

export function applySavedSessions(sessions: MixerSession[], prefs?: Partial<MixerPrefs> | null): MixerSession[] {
  if (!prefs?.sessions) return sessions;
  return sessions.map((session) => {
    const saved = savedSessionPref(session, prefs);
    return saved ? { ...session, volume: saved.volume, muted: saved.muted } : session;
  });
}

export function savedSessionRestoreMessages(
  live: MixerSession[],
  prefs?: Partial<MixerPrefs> | null,
): Array<{ type: "mixer-app"; pid: number; volume: number; muted: boolean }> {
  const messages: Array<{ type: "mixer-app"; pid: number; volume: number; muted: boolean }> = [];
  for (const session of live) {
    const saved = savedSessionPref(session, prefs);
    if (!saved) continue;
    if (saved.volume === session.volume && saved.muted === session.muted) continue;
    messages.push({ type: "mixer-app", pid: session.pid, volume: saved.volume, muted: saved.muted });
  }
  return messages;
}

export const VIEWER_PREFS_WAIT_MS = 1200;

export async function waitForViewerPrefs<T>(load: Promise<T>, timeoutMs = VIEWER_PREFS_WAIT_MS): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      load,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function readLocalViewerPrefs(
  hostId: string,
  storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage,
): HostViewerPrefs | null {
  const raw = storage?.getItem(storageKey(hostId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as HostViewerPrefs;
    if (parsed?.mixer) parsed.mixer = migrateMixerPrefs(parsed.mixer);
    return parsed;
  } catch {
    return null;
  }
}

export function writeLocalViewerPrefs(
  hostId: string,
  prefs: HostViewerPrefs,
  storage: Pick<Storage, "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage,
): void {
  storage?.setItem(storageKey(hostId), JSON.stringify(prefs));
}

export async function loadViewerPrefs(hostId: string): Promise<HostViewerPrefs> {
  try {
    const data = await api<{ prefs: HostViewerPrefs }>(`/api/hosts/${encodeURIComponent(hostId)}/viewer-prefs`);
    if (data.prefs && (data.prefs.mixer || data.prefs.splitRatio != null || data.prefs.fitMode || data.prefs.bottomMargin != null || data.prefs.playerWidth != null || data.prefs.dualWidth != null || data.prefs.theaterPlayer != null || data.prefs.desktopAudio != null)) {
      const migrated = data.prefs.mixer ? { ...data.prefs, mixer: migrateMixerPrefs(data.prefs.mixer) } : data.prefs;
      writeLocalViewerPrefs(hostId, migrated);
      return migrated;
    }
  } catch {
    // Fall back to the last local copy when Lab is unreachable.
  }
  const local = readLocalViewerPrefs(hostId);
  if (local?.mixer) return { ...local, mixer: migrateMixerPrefs(local.mixer) };
  return local ?? {};
}

export async function saveViewerPrefs(hostId: string, prefs: HostViewerPrefs): Promise<HostViewerPrefs> {
  const current = readLocalViewerPrefs(hostId) ?? {};
  const next = { ...current, ...prefs, mixer: prefs.mixer ? migrateMixerPrefs({ ...current.mixer, ...prefs.mixer }) : current.mixer };
  writeLocalViewerPrefs(hostId, next);
  try {
    const data = await api<{ prefs: HostViewerPrefs }>(`/api/hosts/${encodeURIComponent(hostId)}/viewer-prefs`, {
      method: "PUT",
      body: JSON.stringify(next),
    });
    writeLocalViewerPrefs(hostId, data.prefs);
    return data.prefs;
  } catch {
    return next;
  }
}

export function readHandedness(
  storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage,
): Handedness {
  return storage?.getItem(HANDDEDNESS_STORAGE_KEY) === "left" ? "left" : "right";
}

export function writeHandedness(
  handedness: Handedness,
  storage: Pick<Storage, "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage,
): void {
  storage?.setItem(HANDDEDNESS_STORAGE_KEY, handedness);
}

export function swapSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5;
  return Math.min(0.8, Math.max(0.2, 1 - ratio));
}
