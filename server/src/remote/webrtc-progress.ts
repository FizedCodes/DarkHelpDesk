import crypto from "node:crypto";
import type { MonitorBounds } from "./monitors.js";

export const WEBRTC_STAGES = [
  { id: "tools", label: "Checking WebRTC streamer", percent: 8 },
  { id: "connect", label: "Opening SSH session", percent: 18 },
  { id: "cleanup", label: "Clearing leftover streamer files", percent: 28 },
  { id: "upload", label: "Uploading portable WebRTC streamer", percent: 48 },
  { id: "service", label: "Starting hidden streamer task", percent: 70 },
  { id: "monitors", label: "Detecting displays", percent: 82 },
  { id: "tunnel", label: "Opening SSH relay", percent: 92 },
  { id: "viewer", label: "Connecting WebRTC viewer", percent: 100 },
] as const;

export type WebrtcStageId = (typeof WEBRTC_STAGES)[number]["id"];

export interface WebrtcProgressState {
  id: string;
  hostId: string;
  status: "running" | "succeeded" | "failed";
  stage: WebrtcStageId;
  label: string;
  percent: number;
  startedAt: string;
  error: string | null;
  sessionId: string | null;
  monitors: MonitorBounds[];
}

export class WebrtcProgressStore {
  private readonly jobs = new Map<string, WebrtcProgressState>();
  private readonly listeners = new Map<string, Set<(state: WebrtcProgressState) => void>>();

  create(hostId: string): WebrtcProgressState {
    const state: WebrtcProgressState = {
      id: crypto.randomUUID(),
      hostId,
      status: "running",
      stage: "tools",
      label: WEBRTC_STAGES[0].label,
      percent: WEBRTC_STAGES[0].percent,
      startedAt: new Date().toISOString(),
      error: null,
      sessionId: null,
      monitors: [],
    };
    this.jobs.set(state.id, state);
    return state;
  }

  get(id: string): WebrtcProgressState | undefined {
    return this.jobs.get(id);
  }

  stage(id: string, stage: WebrtcStageId, label?: string): void {
    const job = this.jobs.get(id);
    if (!job || job.status !== "running") return;
    const meta = WEBRTC_STAGES.find((item) => item.id === stage) ?? WEBRTC_STAGES[0];
    job.stage = meta.id;
    job.label = label ?? meta.label;
    job.percent = meta.percent;
    this.emit(job);
  }

  succeed(id: string, payload: { sessionId: string; monitors: MonitorBounds[] }): void {
    const job = this.jobs.get(id);
    if (!job) return;
    job.status = "succeeded";
    job.stage = "viewer";
    job.label = "Connecting WebRTC viewer";
    job.percent = 100;
    job.sessionId = payload.sessionId;
    job.monitors = payload.monitors;
    this.emit(job);
  }

  fail(id: string, error: string): void {
    const job = this.jobs.get(id);
    if (!job) return;
    job.status = "failed";
    job.error = error;
    this.emit(job);
  }

  subscribe(id: string, listener: (state: WebrtcProgressState) => void): () => void {
    const set = this.listeners.get(id) ?? new Set();
    set.add(listener);
    this.listeners.set(id, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(id);
    };
  }

  private emit(state: WebrtcProgressState): void {
    const set = this.listeners.get(state.id);
    if (!set) return;
    for (const listener of set) listener(state);
  }
}
