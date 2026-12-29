export const HEARTBEAT_TIMEOUT_MS = 6000;
export const DECODE_STALL_MS = 10_000;
export const DECODE_STALL_KEYFRAME_ATTEMPTS = 2;
export const FIRST_FRAME_KEYFRAME_MS = 4000;
export const KEYFRAME_DEBOUNCE_MS = 750;
export const HEALTHY_RESET_MS = 20_000;
export const STATS_INTERVAL_MS = 1000;

export type MediaTransport = "webrtc" | "ws";

export interface MonitorDecodeState {
  lastReceivedAt: number;
  lastDecodedAt: number;
  keyframeAttempts: number;
}

export function heartbeatStalled(options: { now: number; lastBeat: number; timeoutMs?: number }): boolean {
  if (options.lastBeat <= 0) return false;
  return options.now - options.lastBeat >= (options.timeoutMs ?? HEARTBEAT_TIMEOUT_MS);
}

export function shouldReconnectForLiveness(options: {
  live: boolean;
  now: number;
  lastBeat: number;
  transportClosed?: boolean;
  timeoutMs?: number;
}): boolean {
  if (!options.live) return false;
  if (options.transportClosed) return true;
  return heartbeatStalled({ now: options.now, lastBeat: options.lastBeat, timeoutMs: options.timeoutMs });
}

export function decodeStallDecision(options: {
  now: number;
  lastReceivedAt: number;
  lastDecodedAt: number;
  keyframeAttempts: number;
  stallMs?: number;
  maxKeyframeAttempts?: number;
}): { requestKeyframe: boolean; reconnect: boolean } {
  const stallMs = options.stallMs ?? DECODE_STALL_MS;
  const maxAttempts = options.maxKeyframeAttempts ?? DECODE_STALL_KEYFRAME_ATTEMPTS;
  if (options.lastReceivedAt <= 0) return { requestKeyframe: false, reconnect: false };
  const decodedAt = options.lastDecodedAt > 0 ? options.lastDecodedAt : 0;
  const waitingSince = decodedAt > 0 ? decodedAt : options.lastReceivedAt;
  if (options.now - waitingSince < stallMs) return { requestKeyframe: false, reconnect: false };
  if (options.now - options.lastReceivedAt >= stallMs && decodedAt > 0 && options.lastReceivedAt <= decodedAt) {
    return { requestKeyframe: false, reconnect: false };
  }
  if (options.keyframeAttempts < maxAttempts) return { requestKeyframe: true, reconnect: false };
  return { requestKeyframe: false, reconnect: true };
}

export function shouldRequestKeyframe(options: { now: number; lastRequestAt: number; debounceMs?: number }): boolean {
  const debounceMs = options.debounceMs ?? KEYFRAME_DEBOUNCE_MS;
  if (options.lastRequestAt <= 0) return true;
  return options.now - options.lastRequestAt >= debounceMs;
}

export function statsSnapshot(options: {
  decodedByMonitor: Record<number, number>;
  bytes: number;
  elapsedMs: number;
  codec: string;
  received?: number;
  decoded?: number;
  decodeErrors?: number;
}): {
  fps: number;
  mbps: number;
  codec: string;
  fpsByMonitor: Record<number, number>;
  received?: number;
  decoded?: number;
  decodeErrors?: number;
} {
  const elapsed = Math.max(0.001, options.elapsedMs / 1000);
  const fpsByMonitor: Record<number, number> = {};
  let fps = 0;
  for (const [index, count] of Object.entries(options.decodedByMonitor)) {
    const value = count / elapsed;
    fpsByMonitor[Number(index)] = value;
    fps += value;
  }
  return {
    fps,
    mbps: (options.bytes * 8) / elapsed / 1_000_000,
    codec: options.codec,
    fpsByMonitor,
    received: options.received,
    decoded: options.decoded,
    decodeErrors: options.decodeErrors,
  };
}

export interface SimulatedMonitor {
  index: number;
  received: number;
  decoded: number;
}

export interface StaticSessionSimResult {
  reconnects: number;
  live: boolean;
  lastImageKept: boolean;
  fps: number;
  mbps: number;
  status: "Live" | "Stalled";
  transport: MediaTransport;
}

export function simulateStaticTwoMonitorSession(options: {
  transport: MediaTransport;
  durationMs: number;
  heartbeatEveryMs?: number;
  stopHeartbeatsAtMs?: number;
  tickMs?: number;
}): StaticSessionSimResult {
  const heartbeatEveryMs = options.heartbeatEveryMs ?? 1000;
  const tickMs = options.tickMs ?? 1000;
  let now = 0;
  let lastBeat = 0;
  let live = false;
  let reconnects = 0;
  let lastImageKept = false;
  let decodedWindow = 0;
  let bytesWindow = 0;
  let fps = 0;
  let mbps = 0;
  const monitors: SimulatedMonitor[] = [
    { index: 0, received: 0, decoded: 0 },
    { index: 1, received: 0, decoded: 0 },
  ];

  const noteFrame = (bytes: number) => {
    for (const monitor of monitors) {
      monitor.received += 1;
      monitor.decoded += 1;
    }
    decodedWindow += monitors.length;
    bytesWindow += bytes;
    lastImageKept = true;
    live = true;
    lastBeat = now;
  };

  noteFrame(40_000);

  while (now < options.durationMs) {
    now += tickMs;
    const heartbeatsStopped = options.stopHeartbeatsAtMs != null && now >= options.stopHeartbeatsAtMs;
    if (!heartbeatsStopped && now % heartbeatEveryMs === 0) {
      lastBeat = now;
    }
    if (live && shouldReconnectForLiveness({ live, now, lastBeat })) {
      reconnects += 1;
      live = false;
    }
    fps = decodedWindow / (tickMs / 1000);
    mbps = (bytesWindow * 8) / (tickMs / 1000) / 1_000_000;
    decodedWindow = 0;
    bytesWindow = 0;
  }

  return {
    reconnects,
    live,
    lastImageKept,
    fps,
    mbps,
    status: live ? "Live" : "Stalled",
    transport: options.transport,
  };
}

export function reconnectDelayMs(attempt: number, backoffMs: readonly number[] = [500, 1000, 2000, 4000, 8000]): number {
  if (attempt <= 0) return backoffMs[0] ?? 500;
  return backoffMs[Math.min(attempt, backoffMs.length) - 1] ?? backoffMs[backoffMs.length - 1] ?? 8000;
}
