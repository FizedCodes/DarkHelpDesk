import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { DEFAULT_DESKTOP_VOLUME } from "../viewerPrefs";
import { formatDesktopAudioDiagnostics, readDesktopAudioDiagnostics } from "../webrtcAudio";

export interface MixerSession {
  pid: number;
  name: string;
  volume: number;
  muted: boolean;
  output?: string;
  hidePid?: boolean;
  icon?: string;
  exe?: string;
  attachError?: string;
}

export interface MixerMic {
  id: string;
  name: string;
}

export type IsolationMode = "light" | "standard" | "strong";

export interface MixerState {
  master: number;
  muted: boolean;
  captureMic: boolean;
  micVolume: number;
  micBoost: boolean;
  micAgc: boolean;
  autoDuck: boolean;
  voiceIsolation: boolean;
  voiceIsolationMode: IsolationMode;
  roomBoost?: boolean;
  separateMic?: boolean;
  noiseAwareAgc?: boolean;
  micRawChannels?: number;
  micArray?: boolean;
  rnnoiseAvailable?: boolean;
  micDevice: string;
  detectedMic?: string;
  outputDevice: string;
  sessions: MixerSession[];
  mics: MixerMic[];
  outputs: MixerMic[];
  desktopPeak?: number;
  micPeak?: number;
  micPeakDb?: number;
  micGainDb?: number;
  audioSentPps?: number;
  masterTouched?: boolean;
  error?: string;
}

export const DEFAULT_MIXER: MixerState = {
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
  micDevice: "auto",
  outputDevice: "auto",
  sessions: [],
  mics: [],
  outputs: [],
};

function peakPercent(peak?: number): number {
  if (!peak || peak <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((peak / 32767) * 100)));
}

function peakDb(peak?: number, reported?: number): string {
  if (typeof reported === "number" && Number.isFinite(reported)) {
    return `${reported.toFixed(1)} dB`;
  }
  if (!peak || peak <= 0) return "-60.0 dB";
  const db = Math.max(-60, 20 * Math.log10(peak / 32767));
  return `${db.toFixed(1)} dB`;
}

function formatGainDb(volume: number, boost: boolean, reported?: number): string {
  const gain = reported ?? (volume <= 0 ? -60 : 20 * Math.log10((boost || volume > 100 ? Math.min(volume, 300) : Math.min(volume, 100)) / 100));
  const rounded = Math.round(gain * 10) / 10;
  return `${rounded > 0 ? "+" : ""}${rounded.toFixed(1)} dB`;
}

function sessionInitial(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed.slice(0, 1).toUpperCase() : "?";
}

export function AudioMixer({
  open,
  state,
  onClose,
  onChange,
  onRefresh,
}: {
  open: boolean;
  state: MixerState;
  onClose: () => void;
  onChange: (next: MixerState) => void;
  onRefresh: () => void;
}) {
  const [diagnostics, setDiagnostics] = useState(() => formatDesktopAudioDiagnostics(readDesktopAudioDiagnostics()));
  const strongAvailable = state.rnnoiseAvailable !== false;
  const isolationMode = state.voiceIsolationMode === "standard" || state.voiceIsolationMode === "strong" || state.voiceIsolationMode === "light"
    ? (state.voiceIsolationMode === "strong" && !strongAvailable ? "light" : state.voiceIsolationMode)
    : "light";

  useEffect(() => {
    if (!open) return;
    const sync = () => setDiagnostics(formatDesktopAudioDiagnostics(readDesktopAudioDiagnostics()));
    sync();
    const timer = window.setInterval(sync, 400);
    return () => window.clearInterval(timer);
  }, [open]);

  if (!open) return null;
  const drawer = (
    <div className="mixer-drawer panel" role="dialog" aria-label="Audio Mixer">
      <div className="mixer-drawer-pin">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div>
            <h2 className="font-semibold">Audio Mixer</h2>
            <p className="text-xs text-[var(--muted)]">Desktop audio, output device, per-app volume, and optional mic capture.</p>
            <p className="mt-1 text-xs text-[var(--muted)]">{diagnostics}</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              Sent {state.audioSentPps ?? 0} pkt/s · Received {readDesktopAudioDiagnostics().packetsPerSec} pkt/s
            </p>
          </div>
          <div className="flex gap-2">
            <button className="btn text-xs" onClick={onRefresh}>
              Refresh
            </button>
            <button className="btn text-xs" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      </div>
      <div className="mixer-drawer-scroll">
        <label className="mb-3 block text-sm">
          Desktop Audio Volume · {state.master}%
          <input
            className="mt-1 w-full"
            type="range"
            min={0}
            max={100}
            value={state.master}
            onChange={(e) => onChange({ ...state, master: Number(e.target.value), masterTouched: true })}
          />
        </label>
        <div className="mb-2 h-1.5 overflow-hidden rounded bg-[#1b212c]" aria-label="Desktop level">
          <div className="h-full bg-[var(--accent)]" style={{ width: `${peakPercent(state.desktopPeak)}%` }} />
        </div>
        <p className="mb-3 text-[10px] uppercase tracking-[0.14em] text-[var(--muted)]">Desktop level {peakPercent(state.desktopPeak)}%</p>
        <label className="mb-4 flex items-center gap-2 text-sm text-[var(--muted)]">
          <input type="checkbox" checked={state.muted} onChange={(e) => onChange({ ...state, muted: e.target.checked, masterTouched: true })} />
          Mute desktop audio
        </label>
        <label className="mb-4 block text-sm text-[var(--muted)]">
          Output Device
          <select
            className="input mt-1"
            value={state.outputDevice}
            onChange={(e) => onChange({ ...state, outputDevice: e.target.value })}
          >
            <option value="auto">All System Audio (Auto)</option>
            <option value="default">Default Output</option>
            {state.outputs.map((output) => (
              <option key={output.id} value={output.id}>
                {output.name}
              </option>
            ))}
          </select>
        </label>
        {state.error ? <div className="mb-3 rounded-lg border border-[var(--warn)] p-2 text-sm text-[var(--warn)]">{state.error}</div> : null}
        <label className="mb-2 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={state.captureMic}
            onChange={(e) => {
              const captureMic = e.target.checked;
              const next = { ...state, captureMic };
              if (captureMic && !state.masterTouched && state.master >= 100 && !state.muted) next.master = 60;
              onChange(next);
            }}
          />
          Capture Mic
        </label>
        <p className="mb-3 text-xs text-[var(--muted)]">On by default. When off, the target microphone stays closed.</p>
        <label className="mb-3 block text-sm">
          Mic Volume · {state.micVolume}% · {formatGainDb(state.micVolume, state.micBoost, state.micGainDb)}
          <input
            className="mt-1 w-full"
            type="range"
            min={0}
            max={state.micBoost ? 300 : 100}
            value={state.micVolume}
            disabled={!state.captureMic}
            onChange={(e) => onChange({ ...state, micVolume: Number(e.target.value) })}
          />
        </label>
        <div className="mb-2 h-1.5 overflow-hidden rounded bg-[#1b212c]" aria-label="Mic level">
          <div className="h-full bg-[var(--accent-2)]" style={{ width: `${peakPercent(state.micPeak)}%` }} />
        </div>
        <p className="mb-3 text-[10px] uppercase tracking-[0.14em] text-[var(--muted)]">Mic level {peakDb(state.micPeak, state.micPeakDb)} · {peakPercent(state.micPeak)}%</p>
        <label className="mb-3 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={state.micBoost}
            disabled={!state.captureMic}
            onChange={(e) =>
              onChange({
                ...state,
                micBoost: e.target.checked,
                micVolume: e.target.checked ? state.micVolume : Math.min(state.micVolume, 100),
              })
            }
          />
          Boost mic (up to 300%)
        </label>
        <p className="mb-3 text-xs text-[var(--muted)]">Boost mic (up to 300%) extends the slider range above 100%.</p>
        <label className="mb-2 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={state.micAgc}
            disabled={!state.captureMic}
            onChange={(e) => onChange({ ...state, micAgc: e.target.checked })}
          />
          Voice AGC / compressor
        </label>
        <label className="mb-2 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={state.voiceIsolation}
            disabled={!state.captureMic}
            onChange={(e) => onChange({ ...state, voiceIsolation: e.target.checked })}
          />
          Voice isolation (fan filter)
        </label>
        <label className="mb-2 block text-sm text-[var(--muted)]">
          Isolation mode
          <select
            className="input mt-1"
            value={isolationMode}
            disabled={!state.captureMic || !state.voiceIsolation}
            onChange={(e) => {
              const value = e.target.value;
              onChange({ ...state, voiceIsolationMode: value === "standard" || value === "strong" ? value : "light" });
            }}
          >
            <option value="light">Light</option>
            <option value="standard">Standard spectral</option>
            <option value="strong" disabled={!strongAvailable}>
              Strong (AI)
            </option>
          </select>
        </label>
        <p className="mb-3 text-xs text-[var(--muted)]">
          Light is the default for a new host. It removes stationary fan and hiss and keeps every voice.
          Strong (AI) stays opt-in and uses RNNoise when the streamer can load it.
        </p>
        <label className="mb-2 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={Boolean(state.roomBoost)}
            disabled={!state.captureMic}
            onChange={(e) => onChange({ ...state, roomBoost: e.target.checked })}
          />
          Room boost
        </label>
        <label className="mb-2 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={Boolean(state.separateMic)}
            disabled={!state.captureMic}
            onChange={(e) => onChange({ ...state, separateMic: e.target.checked })}
          />
          Separate mic stream (beta)
        </label>
        <label className="mb-2 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={Boolean(state.noiseAwareAgc)}
            disabled={!state.captureMic || !state.micAgc}
            onChange={(e) => onChange({ ...state, noiseAwareAgc: e.target.checked })}
          />
          Noise-aware AGC (beta)
        </label>
        <p className="mb-3 text-xs text-[var(--muted)]">
          Room boost runs in this browser on the received audio. Isolation turns off, distant speech is lifted, and a limiter keeps the level from clipping.
        </p>
        {state.micRawChannels != null ? (
          <p className="mb-3 text-xs text-[var(--muted)]">
            Mic channels: {state.micRawChannels}
            {state.micArray ? " (array)" : ""}
          </p>
        ) : null}
        <label className="mb-3 flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={state.autoDuck}
            disabled={!state.captureMic}
            onChange={(e) => onChange({ ...state, autoDuck: e.target.checked })}
          />
          Auto-duck desktop while speaking
        </label>
        <label className="mb-3 block text-sm text-[var(--muted)]">
          Mic Device
          <select
            className="input mt-1"
            value={state.micDevice}
            disabled={!state.captureMic}
            onChange={(e) => onChange({ ...state, micDevice: e.target.value })}
          >
            <option value="auto">
              {state.micDevice === "auto" && state.detectedMic ? `Auto · ${state.detectedMic}` : "Auto (Windows Default Mic)"}
            </option>
            <option value="default">Default Microphone</option>
            {state.mics.map((mic) => (
              <option key={mic.id} value={mic.id}>
                {mic.name}
              </option>
            ))}
          </select>
        </label>
        <div className="mb-3 text-xs uppercase tracking-[0.16em] text-[var(--muted)]">Per-app sessions</div>
        <p className="mb-3 text-xs text-[var(--muted)]">These sliders adjust app volumes on the remote PC.</p>
        {state.sessions.length === 0 ? (
          <p className="mb-4 text-sm text-[var(--muted)]">No active audio sessions yet. Connect WebRTC and press Refresh.</p>
        ) : (
          <div className="mixer-app-grid mb-4">
            {state.sessions.map((session) => (
              <div key={session.pid} className="mixer-app-tile">
                <div className="mixer-app-tile-head">
                  {session.icon ? (
                    <img src={session.icon} alt="" className="mixer-app-icon" />
                  ) : (
                    <span className="mixer-app-icon mixer-app-icon-fallback">{sessionInitial(session.name)}</span>
                  )}
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold">{session.name}</div>
                    {session.hidePid || session.pid >= 1_000_000_000 ? null : (
                      <div className="truncate text-[10px] text-[var(--muted)]">PID {session.pid}</div>
                    )}
                    {session.output ? <div className="truncate text-[10px] text-[var(--muted)]">{session.output}</div> : null}
                    {session.attachError ? <div className="truncate text-[10px] text-[var(--danger)]">{session.attachError}</div> : null}
                  </div>
                </div>
                <input
                  className="w-full"
                  type="range"
                  min={0}
                  max={100}
                  value={session.volume}
                  aria-label={`${session.name} volume`}
                  onChange={(e) =>
                    onChange({
                      ...state,
                      sessions: state.sessions.map((item) =>
                        item.pid === session.pid ? { ...item, volume: Number(e.target.value) } : item,
                      ),
                    })
                  }
                />
                <label className="mt-1 flex items-center gap-1 text-xs text-[var(--muted)]">
                  <input
                    type="checkbox"
                    checked={session.muted}
                    onChange={(e) =>
                      onChange({
                        ...state,
                        sessions: state.sessions.map((item) => (item.pid === session.pid ? { ...item, muted: e.target.checked } : item)),
                      })
                    }
                  />
                  Mute
                </label>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
  if (typeof document !== "undefined" && document.body) return createPortal(drawer, document.body);
  return drawer;
}
