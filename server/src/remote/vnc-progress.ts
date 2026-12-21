import crypto from "node:crypto";
import type { MonitorBounds } from "./monitors.js";

export const VNC_STAGES = [
  { id: "tools", label: "Checking VNC tools", percent: 8 },
  { id: "connect", label: "Opening SSH session", percent: 18 },
  { id: "cleanup", label: "Clearing leftover VNC files", percent: 28 },
  { id: "upload", label: "Uploading portable TightVNC", percent: 48 },
  { id: "service", label: "Starting temporary VNC service", percent: 70 },
  { id: "monitors", label: "Detecting displays", percent: 82 },
  { id: "tunnel", label: "Opening SSH tunnel", percent: 92 },
  { id: "viewer", label: "Connecting VNC viewer", percent: 100 },
] as const;

export type VncStageId = (typeof VNC_STAGES)[number]["id"];

export interface VncProgressState {
  id: string;
  hostId: string;
  status: "running" | "succeeded" | "failed";
  stage: VncStageId;
  label: string;
  percent: number;
  startedAt: string;
  error: string | null;
  sessionId: string | null;
  password: string | null;
  monitors: MonitorBounds[];
}

const MAX_FINISHED_VNC_PROGRESS = 20;

export class VncProgressStore {
  private readonly jobs = new Map<string, VncProgressState>();
  private readonly listeners = new Map<string, Set<(state: VncProgressState) => void>>();

  create(hostId: string): VncProgressState {
    const state: VncProgressState = {
      id: crypto.randomUUID(),
      hostId,
      status: "running",
      stage: "tools",
      label: VNC_STAGES[0].label,
      percent: VNC_STAGES[0].percent,
      startedAt: new Date().toISOString(),
      error: null,
      sessionId: null,
      password: null,
      monitors: [],
    };
    this.jobs.set(state.id, state);
    return state;
  }

  get(id: string): VncProgressState | undefined {
    return this.jobs.get(id);
  }

  stage(id: string, stage: VncStageId, label?: string): void {
    const job = this.jobs.get(id);
    if (!job || job.status !== "running") return;
    const meta = VNC_STAGES.find((item) => item.id === stage) ?? VNC_STAGES[0];
    job.stage = meta.id;
    job.label = label ?? meta.label;
    job.percent = meta.percent;
    this.emit(job);
  }

  succeed(
    id: string,
    payload: { sessionId: string; password: string; monitors: MonitorBounds[] },
  ): void {
    const job = this.jobs.get(id);
    if (!job) return;
    job.status = "succeeded";
    job.stage = "viewer";
    job.label = "Connecting VNC viewer";
    job.percent = 100;
    job.sessionId = payload.sessionId;
    job.password = payload.password;
    job.monitors = payload.monitors;
    this.emit(job);
    this.pruneFinished();
  }

  fail(id: string, error: string): void {
    const job = this.jobs.get(id);
    if (!job) return;
    job.status = "failed";
    job.error = error;
    this.emit(job);
    this.pruneFinished();
  }

  subscribe(id: string, listener: (state: VncProgressState) => void): () => void {
    const set = this.listeners.get(id) ?? new Set();
    set.add(listener);
    this.listeners.set(id, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(id);
    };
  }

  private pruneFinished(): void {
    const finished = [...this.jobs.values()]
      .filter((job) => job.status !== "running")
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    while (finished.length > MAX_FINISHED_VNC_PROGRESS) {
      const oldest = finished.shift();
      if (!oldest) break;
      this.jobs.delete(oldest.id);
      this.listeners.delete(oldest.id);
    }
  }

  private emit(state: VncProgressState): void {
    const set = this.listeners.get(state.id);
    if (!set) return;
    for (const listener of set) listener(state);
  }
}
