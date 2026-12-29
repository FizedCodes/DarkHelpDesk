import { api } from "./api";
import type { MixerSession, MixerState } from "./components/AudioMixer";

export const DEFAULT_DESKTOP_VOLUME = 60;
export const VIEWER_PREFS_STORAGE_PREFIX = "dhd.viewerPrefs.";
export const HANDDEDNESS_STORAGE_KEY = "dhd.mobileHandedness";

export type FitMode = "window" | "width";
export type IsolationMode = "standard" | "strong";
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
  micDevice: string;
  outputDevice: string;
  sessions: Record<string, MixerSessionPref>;
}

export interface HostViewerPrefs {
  mixer?: Partial<MixerPrefs>;
  splitRatio?: number;
  fitMode?: FitMode;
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
  voiceIsolationMode: "strong",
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

export function normalizeIsolationMode(mode: unknown): IsolationMode {
  return mode === "standard" ? "standard" : "strong";
}

export function mixerPrefsFromState(state: MixerState): MixerPrefs {
  const sessions: Record<string, MixerSessionPref> = {};
  for (const session of state.sessions) {
    sessions[session.name || String(session.pid)] = { volume: session.volume, muted: session.muted };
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
    const saved = prefs.sessions?.[session.name] ?? prefs.sessions?.[String(session.pid)];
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
    voiceIsolationMode: normalizeIsolationMode(prefs.voiceIsolationMode ?? base.voiceIsolationMode),
    micDevice: prefs.micDevice ?? base.micDevice,
    outputDevice: prefs.outputDevice ?? base.outputDevice,
    sessions,
    masterTouched: true,
  };
}

export function applySavedSessions(sessions: MixerSession[], prefs?: Partial<MixerPrefs> | null): MixerSession[] {
  if (!prefs?.sessions) return sessions;
  return sessions.map((session) => {
    const saved = prefs.sessions?.[session.name] ?? prefs.sessions?.[String(session.pid)];
    return saved ? { ...session, volume: saved.volume, muted: saved.muted } : session;
  });
}

export function readLocalViewerPrefs(
  hostId: string,
  storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage,
): HostViewerPrefs | null {
  const raw = storage?.getItem(storageKey(hostId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as HostViewerPrefs;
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
    if (data.prefs && (data.prefs.mixer || data.prefs.splitRatio != null || data.prefs.fitMode)) {
      writeLocalViewerPrefs(hostId, data.prefs);
      return data.prefs;
    }
  } catch {
    // Fall back to the last local copy when Lab is unreachable.
  }
  return readLocalViewerPrefs(hostId) ?? {};
}

export async function saveViewerPrefs(hostId: string, prefs: HostViewerPrefs): Promise<HostViewerPrefs> {
  const current = readLocalViewerPrefs(hostId) ?? {};
  const next = { ...current, ...prefs, mixer: prefs.mixer ? { ...DEFAULT_MIXER_PREFS, ...current.mixer, ...prefs.mixer } : current.mixer };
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
