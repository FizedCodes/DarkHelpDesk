export const HEARTBEAT_TIMEOUT_MS = 6000;
export const DECODE_STALL_MS = 10_000;
export const DECODE_STALL_KEYFRAME_ATTEMPTS = 2;
export const FIRST_FRAME_KEYFRAME_MS = 4000;
export const KEYFRAME_DEBOUNCE_MS = 750;
export const KEYFRAME_WAIT_DEBOUNCE_MS = 2000;
export const KEYFRAME_ZOOM_DEBOUNCE_MS = 1200;
export const HEALTHY_RESET_MS = 20_000;
export const STATS_INTERVAL_MS = 1000;
export const DECODE_LAG_HOLD_MS = 1000;
export const DECODE_LAG_MIN_FRAMES = 5;
export const DECODE_LAG_MAX_FRAMES = 10;
export const DECODE_LAG_MS = 1000;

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
  hidden?: boolean;
  hiddenTabEnabled?: boolean;
  resumeGraceUntil?: number;
}): boolean {
  if (!options.live) return false;
  if (options.hiddenTabEnabled && options.hidden) return false;
  if (options.resumeGraceUntil != null && options.now < options.resumeGraceUntil) return false;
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

export function decodeFrameGap(received: number, decoded: number): number {
  return Math.max(0, received - decoded);
}

export function decodeLagFrameThreshold(fps = 1): number {
  const rate = Number.isFinite(fps) && fps > 0 ? fps : 1;
  const oneSecondFrames = Math.max(1, Math.round(rate));
  return Math.max(DECODE_LAG_MIN_FRAMES, Math.min(DECODE_LAG_MAX_FRAMES, oneSecondFrames));
}

export function estimateDecodeLagMs(options: { gap: number; fps?: number; queueSize?: number }): number {
  const frames = Math.max(options.gap, options.queueSize ?? 0);
  if (frames <= 0) return 0;
  const fps = options.fps != null && options.fps > 0 ? options.fps : 1;
  return Math.round((frames / fps) * 1000);
}

export function decodeLagDecision(options: {
  now: number;
  received: number;
  decoded: number;
  decodeQueueSize?: number;
  fps?: number;
  lagSince: number;
  lastResyncAt: number;
  holdMs?: number;
  debounceMs?: number;
}): { lagging: boolean; resync: boolean; lagSince: number; gap: number; lagMs: number; threshold: number } {
  const gap = decodeFrameGap(options.received, options.decoded);
  const queueSize = Math.max(0, options.decodeQueueSize ?? 0);
  const threshold = decodeLagFrameThreshold(options.fps ?? 1);
  const lagMs = estimateDecodeLagMs({ gap, fps: options.fps, queueSize });
  const lagging = gap >= threshold || queueSize >= threshold || lagMs >= DECODE_LAG_MS;
  if (!lagging) {
    return { lagging: false, resync: false, lagSince: 0, gap, lagMs, threshold };
  }
  const lagSince = options.lagSince > 0 ? options.lagSince : options.now;
  const holdMs = options.holdMs ?? DECODE_LAG_HOLD_MS;
  const held = options.now - lagSince >= holdMs;
  const resync = held && shouldRequestKeyframe({ now: options.now, lastRequestAt: options.lastResyncAt, debounceMs: options.debounceMs });
  return { lagging: true, resync, lagSince, gap, lagMs, threshold };
}

export function decodeCatchingUp(options: {
  received?: number;
  decoded?: number;
  decodeQueueSize?: number;
  lagMs?: number;
  catchingUp?: boolean;
  fps?: number;
}): boolean {
  const gap = decodeFrameGap(options.received ?? 0, options.decoded ?? 0);
  const threshold = decodeLagFrameThreshold(options.fps ?? 1);
  if (gap >= threshold) return true;
  if ((options.decodeQueueSize ?? 0) >= threshold) return true;
  if ((options.lagMs ?? 0) >= DECODE_LAG_MS) return true;
  if (!options.catchingUp) return false;
  return gap >= threshold || (options.decodeQueueSize ?? 0) >= threshold;
}

export function shouldResyncOnVisible(options: { wasHidden: boolean; visible: boolean }): boolean {
  return options.wasHidden && options.visible;
}

export function shouldSkipVideoDraw(hidden: boolean): boolean {
  return hidden;
}

export function rebaselineDecodeCounters(received: number, decoded: number): { received: number; decoded: number; gap: number } {
  const next = Math.max(received, decoded);
  return { received: next, decoded: next, gap: 0 };
}

export function statsSnapshot(options: {
  decodedByMonitor: Record<number, number>;
  bytes: number;
  elapsedMs: number;
  codec: string;
  received?: number;
  decoded?: number;
  decodeErrors?: number;
  decodeQueueSize?: number;
  catchingUp?: boolean;
  encodePath?: string;
  capturePath?: string;
  streamerVersion?: string;
  streamerHash?: string;
  monitorPaths?: Record<string, string>;
  activeMonitor?: number | null;
  fpsCap?: Record<string, number>;
  idle?: Record<string, boolean>;
}): {
  fps: number;
  mbps: number;
  codec: string;
  fpsByMonitor: Record<number, number>;
  received?: number;
  decoded?: number;
  decodeErrors?: number;
  gap?: number;
  lagMs?: number;
  decodeQueueSize?: number;
  catchingUp?: boolean;
  encodePath?: string;
  capturePath?: string;
  streamerVersion?: string;
  streamerHash?: string;
  monitorPaths?: Record<string, string>;
  activeMonitor?: number | null;
  fpsCap?: Record<string, number>;
  idle?: Record<string, boolean>;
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
    gap: decodeFrameGap(options.received ?? 0, options.decoded ?? 0),
    lagMs: estimateDecodeLagMs({
      gap: decodeFrameGap(options.received ?? 0, options.decoded ?? 0),
      fps,
      queueSize: options.decodeQueueSize,
    }),
    decodeQueueSize: options.decodeQueueSize,
    catchingUp: options.catchingUp,
    encodePath: options.encodePath,
    capturePath: options.capturePath,
    streamerVersion: options.streamerVersion,
    streamerHash: options.streamerHash,
    monitorPaths: options.monitorPaths,
    activeMonitor: options.activeMonitor,
    fpsCap: options.fpsCap,
    idle: options.idle,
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
