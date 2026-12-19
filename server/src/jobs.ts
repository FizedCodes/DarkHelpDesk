import crypto from "node:crypto";
import type { FriendHost, JobKind, JobRecord } from "./types.js";

export class JobStore {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly listeners = new Map<string, Set<(job: JobRecord, line?: string) => void>>();
  private readonly activeByHost = new Map<string, string>();

  create(kind: JobKind, host: FriendHost): JobRecord {
    const existing = this.activeByHost.get(`${host.id}:${kind}`);
    if (existing) {
      const job = this.jobs.get(existing);
      if (job?.state === "running") {
        throw Object.assign(new Error(`A ${kind} job is already running for this host`), { status: 409 });
      }
    }
    const job: JobRecord = {
      id: crypto.randomUUID(),
      kind,
      hostId: host.id,
      hostName: host.name,
      hostname: host.hostname,
      state: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      lines: [],
      error: null,
      archiveRelPath: null,
      screenshots: [],
      result: null,
    };
    this.jobs.set(job.id, job);
    this.activeByHost.set(`${host.id}:${kind}`, job.id);
    return job;
  }

  get(id: string): JobRecord | undefined {
    return this.jobs.get(id);
  }

  append(id: string, line: string): void {
    const job = this.jobs.get(id);
    if (!job) return;
    job.lines.push(line);
    this.emit(job, line);
  }

  patch(id: string, partial: Partial<JobRecord>): JobRecord | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    Object.assign(job, partial);
    this.emit(job);
    return job;
  }

  finish(id: string, state: "succeeded" | "failed", error: string | null = null): JobRecord | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    job.state = state;
    job.error = error;
    job.finishedAt = new Date().toISOString();
    this.activeByHost.delete(`${job.hostId}:${job.kind}`);
    this.emit(job);
    return job;
  }

  latest(hostId: string, kind: JobKind): JobRecord | undefined {
    let found: JobRecord | undefined;
    for (const job of this.jobs.values()) {
      if (job.hostId === hostId && job.kind === kind) {
        if (!found || job.startedAt >= found.startedAt) found = job;
      }
    }
    return found;
  }

  subscribe(id: string, listener: (job: JobRecord, line?: string) => void): () => void {
    const set = this.listeners.get(id) ?? new Set();
    set.add(listener);
    this.listeners.set(id, set);
    return () => {
      set.delete(listener);
    };
  }

  private emit(job: JobRecord, line?: string): void {
    const set = this.listeners.get(job.id);
    if (!set) return;
    for (const listener of set) listener(job, line);
  }
}
