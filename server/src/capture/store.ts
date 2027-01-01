import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { CaptureAuditEntry, CaptureJob, SnapshotRecord } from "../types.js";
import { hashDeviceToken, normalizeIntervalSeconds, validateSnapshotJpeg } from "./logic.js";

interface DeviceCaptureState {
  tokenHash: string;
  lastHeartbeatAt: string | null;
  lastAckAt: string | null;
  ackedJobId: string | null;
  ackedState: string | null;
  lastSequence: number;
  lastSequenceJobId: string | null;
}

interface CaptureFile {
  jobs: CaptureJob[];
  snapshots: SnapshotRecord[];
  devices: Record<string, DeviceCaptureState>;
  audit: CaptureAuditEntry[];
}

const emptyFile = (): CaptureFile => ({ jobs: [], snapshots: [], devices: {}, audit: [] });

/**
 * Persistent desired-state store for Periodic Snapshot Capture.
 * Desired state survives restarts and offline PCs: the agent applies the
 * latest job whenever it next polls `capture-state`.
 */
export class CaptureStore {
  private data: CaptureFile = emptyFile();
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly root: string) {}

  get dir(): string {
    return this.root;
  }

  async ensure(): Promise<void> {
    if (this.loaded) return;
    await fs.mkdir(this.root, { recursive: true });
    try {
      this.data = { ...emptyFile(), ...(JSON.parse(await fs.readFile(this.file(), "utf8")) as CaptureFile) };
    } catch {
      this.data = emptyFile();
      await this.persist();
    }
    this.loaded = true;
  }

  private file(): string {
    return path.join(this.root, "capture-store.json");
  }

  private async persist(): Promise<void> {
    const snapshot = JSON.stringify(this.data, null, 2);
    this.writeChain = this.writeChain.then(async () => {
      await fs.mkdir(this.root, { recursive: true });
      const tmp = `${this.file()}.${process.pid}.tmp`;
      await fs.writeFile(tmp, `${snapshot}\n`, "utf8");
      await fs.rename(tmp, this.file());
    });
    await this.writeChain;
  }

  private device(deviceId: string): DeviceCaptureState {
    this.data.devices[deviceId] ??= {
      tokenHash: "",
      lastHeartbeatAt: null,
      lastAckAt: null,
      ackedJobId: null,
      ackedState: null,
      lastSequence: -1,
      lastSequenceJobId: null,
    };
    return this.data.devices[deviceId];
  }

  deviceState(deviceId: string): DeviceCaptureState {
    return this.device(deviceId);
  }

  async issueDeviceToken(deviceId: string, actor: string): Promise<string> {
    await this.ensure();
    const token = crypto.randomBytes(32).toString("hex");
    this.device(deviceId).tokenHash = hashDeviceToken(token);
    this.audit(deviceId, actor, "capture.token", "Device agent token issued/rotated");
    await this.persist();
    return token;
  }

  hasDeviceToken(deviceId: string): boolean {
    return Boolean(this.data.devices[deviceId]?.tokenHash);
  }

  async start(deviceId: string, intervalRaw: unknown, requestedBy: string): Promise<CaptureJob> {
    await this.ensure();
    const interval = normalizeIntervalSeconds(intervalRaw);
    const now = new Date().toISOString();
    const existing = this.latestJob(deviceId);
    if (existing && existing.desired_state === "running") {
      existing.interval_seconds = interval;
      existing.requested_by = requestedBy;
      existing.updated_at = now;
      this.audit(deviceId, requestedBy, "capture.start", `Capture interval set to ${interval}s (job ${existing.id})`);
      await this.persist();
      return existing;
    }
    const job: CaptureJob = {
      id: crypto.randomUUID(),
      device_id: deviceId,
      desired_state: "running",
      interval_seconds: interval,
      requested_by: requestedBy,
      created_at: now,
      updated_at: now,
    };
    this.data.jobs.push(job);
    this.audit(deviceId, requestedBy, "capture.start", `Snapshot capture started every ${interval}s (job ${job.id})`);
    await this.persist();
    return job;
  }

  async stop(deviceId: string, requestedBy: string): Promise<CaptureJob> {
    await this.ensure();
    const now = new Date().toISOString();
    let job = this.latestJob(deviceId);
    if (!job) {
      job = {
        id: crypto.randomUUID(),
        device_id: deviceId,
        desired_state: "stopped",
        interval_seconds: 5,
        requested_by: requestedBy,
        created_at: now,
        updated_at: now,
      };
      this.data.jobs.push(job);
    } else {
      job.desired_state = "stopped";
      job.requested_by = requestedBy;
      job.updated_at = now;
    }
    this.audit(deviceId, requestedBy, "capture.stop", `Snapshot capture stopped (job ${job.id})`);
    await this.persist();
    return job;
  }

  latestJob(deviceId: string): CaptureJob | null {
    const jobs = this.data.jobs.filter((j) => j.device_id === deviceId);
    return jobs.length ? jobs[jobs.length - 1] : null;
  }

  async touchHeartbeat(deviceId: string): Promise<void> {
    await this.ensure();
    this.device(deviceId).lastHeartbeatAt = new Date().toISOString();
    await this.persist();
  }

  async ack(deviceId: string, jobId: string, appliedState: string, actor = "agent"): Promise<void> {
    await this.ensure();
    const dev = this.device(deviceId);
    dev.lastAckAt = new Date().toISOString();
    dev.ackedJobId = jobId || null;
    dev.ackedState = appliedState;
    dev.lastHeartbeatAt = dev.lastAckAt;
    this.audit(deviceId, actor, "capture.ack", `Agent acknowledged ${appliedState} for job ${jobId || "-"}`);
    await this.persist();
  }

  async addSnapshot(
    deviceId: string,
    input: { captureJobId: string; capturedAt: string; sequence: number; body: Buffer },
  ): Promise<SnapshotRecord> {
    await this.ensure();
    const job = this.latestJob(deviceId);
    if (!job || job.desired_state !== "running") {
      throw Object.assign(new Error("Snapshot capture is not running for this device"), { status: 409 });
    }
    if (input.captureJobId && input.captureJobId !== job.id) {
      throw Object.assign(new Error("capture_job_id does not match the current capture job"), { status: 409 });
    }
    if (!Number.isInteger(input.sequence) || input.sequence < 0) {
      throw Object.assign(new Error("sequence must be a non-negative integer"), { status: 400 });
    }
    const dev = this.device(deviceId);
    if (dev.lastSequenceJobId === job.id && input.sequence <= dev.lastSequence) {
      throw Object.assign(new Error("sequence must increase within a capture job"), { status: 409 });
    }
    const dims = validateSnapshotJpeg(input.body);
    const id = crypto.randomUUID();
    const rel = path.join(deviceId, `${id}.jpg`);
    await fs.mkdir(path.join(this.root, deviceId), { recursive: true });
    await fs.writeFile(path.join(this.root, rel), input.body);
    const record: SnapshotRecord = {
      id,
      device_id: deviceId,
      capture_job_id: job.id,
      captured_at: input.capturedAt || new Date().toISOString(),
      received_at: new Date().toISOString(),
      sequence: input.sequence,
      width: dims.width,
      height: dims.height,
      bytes: input.body.length,
      file: rel,
    };
    this.data.snapshots.push(record);
    dev.lastSequence = input.sequence;
    dev.lastSequenceJobId = job.id;
    dev.lastHeartbeatAt = record.received_at;
    await this.persist();
    return record;
  }

  listSnapshots(deviceId: string, page: number, pageSize: number): { items: SnapshotRecord[]; total: number; page: number; pageSize: number } {
    const all = this.data.snapshots
      .filter((s) => s.device_id === deviceId)
      .sort((a, b) => b.received_at.localeCompare(a.received_at) || b.sequence - a.sequence);
    const safePage = Math.max(1, Math.floor(page) || 1);
    const safeSize = Math.min(100, Math.max(1, Math.floor(pageSize) || 12));
    return { items: all.slice((safePage - 1) * safeSize, safePage * safeSize), total: all.length, page: safePage, pageSize: safeSize };
  }

  latestSnapshot(deviceId: string): SnapshotRecord | null {
    return this.listSnapshots(deviceId, 1, 1).items[0] ?? null;
  }

  snapshotFile(record: SnapshotRecord): string {
    // record.file is server-generated (`<deviceId>/<uuid>.jpg`); never user input.
    return path.join(this.root, record.file);
  }

  getSnapshot(deviceId: string, snapshotId: string): SnapshotRecord | null {
    return this.data.snapshots.find((s) => s.device_id === deviceId && s.id === snapshotId) ?? null;
  }

  /** Delete snapshots older than the retention window. Returns count removed. */
  async prune(retentionDays: number, now = Date.now()): Promise<number> {
    await this.ensure();
    const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
    const kept: SnapshotRecord[] = [];
    let removed = 0;
    for (const snap of this.data.snapshots) {
      if (Date.parse(snap.received_at) < cutoff) {
        removed += 1;
        await fs.rm(this.snapshotFile(snap), { force: true }).catch(() => undefined);
      } else kept.push(snap);
    }
    if (removed) {
      this.data.snapshots = kept;
      this.audit("*", "system", "capture.prune", `Pruned ${removed} snapshot(s) older than ${retentionDays}d`);
      await this.persist();
    }
    return removed;
  }

  auditEntries(deviceId: string): CaptureAuditEntry[] {
    return this.data.audit.filter((e) => e.device_id === deviceId || e.device_id === "*").slice(-200).reverse();
  }

  private audit(device_id: string, actor: string, action: CaptureAuditEntry["action"], detail: string): void {
    this.data.audit.push({ at: new Date().toISOString(), device_id, actor, action, detail });
    if (this.data.audit.length > 1000) this.data.audit.splice(0, this.data.audit.length - 1000);
  }
}
