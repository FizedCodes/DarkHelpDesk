import crypto from "node:crypto";
import type { CaptureDisplayState, CaptureJob } from "../types.js";

export const MIN_INTERVAL_SECONDS = 5;
export const DEFAULT_INTERVAL_SECONDS = 5;
export const MAX_SNAPSHOT_WIDTH = 1280;
export const JPEG_QUALITY = 67;
export const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;

/** Clamp/validate a requested interval. Throws (status 400) below the 5s floor. */
export function normalizeIntervalSeconds(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_INTERVAL_SECONDS;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw Object.assign(new Error("interval_seconds must be an integer"), { status: 400 });
  }
  if (value < MIN_INTERVAL_SECONDS) {
    throw Object.assign(new Error(`interval_seconds must be at least ${MIN_INTERVAL_SECONDS}`), { status: 400 });
  }
  if (value > 3600) {
    throw Object.assign(new Error("interval_seconds must be at most 3600"), { status: 400 });
  }
  return value;
}

/** A capture is fresh only while heartbeats keep arriving; never "Running" forever. */
export function staleAfterMs(intervalSeconds: number): number {
  return Math.max(20_000, intervalSeconds * 3 * 1000);
}

export function deriveCaptureStatus(input: {
  job: CaptureJob | null;
  lastHeartbeatAt: string | null;
  probeOnline: boolean | null;
  now?: number;
}): CaptureDisplayState {
  const { job, lastHeartbeatAt, probeOnline } = input;
  const now = input.now ?? Date.now();
  if (!job || job.desired_state === "stopped") return "Stopped";
  if (!lastHeartbeatAt) return probeOnline ? "Stale/Unknown" : "Offline";
  const age = now - Date.parse(lastHeartbeatAt);
  if (Number.isFinite(age) && age <= staleAfterMs(job.interval_seconds)) return "Running";
  return probeOnline ? "Stale/Unknown" : "Offline";
}

/** Minimal JPEG SOF parser: returns dimensions without decoding the image. */
export function jpegDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) return null;
    const marker = buf[offset + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    const length = buf.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > buf.length + 2) return null;
    // SOF0..SOF15 except DHT/JPG/DAC carry height+width.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7) return null;
      return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

export function validateSnapshotJpeg(buf: Buffer): { width: number; height: number } {
  if (buf.length === 0) throw Object.assign(new Error("Empty snapshot body"), { status: 400 });
  if (buf.length > MAX_SNAPSHOT_BYTES) throw Object.assign(new Error("Snapshot is larger than 5 MB"), { status: 413 });
  const dims = jpegDimensions(buf);
  if (!dims) throw Object.assign(new Error("Snapshot must be a JPEG image"), { status: 400 });
  if (dims.width > MAX_SNAPSHOT_WIDTH) {
    throw Object.assign(new Error(`Snapshot width ${dims.width} exceeds ${MAX_SNAPSHOT_WIDTH}px`), { status: 400 });
  }
  return dims;
}

export function hashDeviceToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function deviceTokenMatches(expectedHash: string, candidate: string): boolean {
  if (!expectedHash || !candidate) return false;
  const a = Buffer.from(hashDeviceToken(candidate));
  const b = Buffer.from(expectedHash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
