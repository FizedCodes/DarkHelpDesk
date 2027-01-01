export const JITTER_TARGET_MIN_MS = 40;
export const JITTER_TARGET_MAX_MS = 300;
export const JITTER_NORMAL_MAX_MS = 80;
export const JITTER_START_MS = 100;
export const JITTER_CAP_MS = 300;
export const JITTER_TRIM_CEILING_MS = 150;
export const CONCEAL_FADE = 0.82;
export const CONCEAL_LIMIT_MS = 60;
export const AUDIO_STALL_MS = 1000;
export const AUDIO_RESYNC_MIN_INTERVAL_MS = 10000;
export const AUDIO_ARRIVAL_MS = 200;
export const TRIM_FADE_MS = 5;

export function jitterTargetMs(jitterMs: number, rttMs = 0): number {
  const stressed = jitterMs > 18 || rttMs > 150;
  if (!stressed) return Math.max(JITTER_TARGET_MIN_MS, Math.min(JITTER_NORMAL_MAX_MS, JITTER_TARGET_MIN_MS + jitterMs));
  return Math.max(JITTER_NORMAL_MAX_MS, Math.min(JITTER_TARGET_MAX_MS, JITTER_NORMAL_MAX_MS + jitterMs + Math.min(140, rttMs / 3)));
}

export function concealHeldSample(hold: number, concealedMs: number): number {
  if (concealedMs >= CONCEAL_LIMIT_MS) return 0;
  return hold * CONCEAL_FADE;
}

export function shouldResyncAudio(options: {
  concealMs: number;
  playbackStuckMs: number;
  packetsArriving: boolean;
  sinceLastResyncMs: number;
}): boolean {
  if (!options.packetsArriving) return false;
  if (options.sinceLastResyncMs < AUDIO_RESYNC_MIN_INTERVAL_MS) return false;
  return options.concealMs > AUDIO_STALL_MS || options.playbackStuckMs > AUDIO_STALL_MS;
}

export interface JitterCounters {
  underruns: number;
  concealedGaps: number;
  bufferDepthMs: number;
  resyncs?: number;
  concealmentMs?: number;
}

export interface JitterPacket {
  samples: Float32Array;
  receivedAt: number;
}

export class AdaptiveJitterBuffer {
  targetMs = JITTER_START_MS;
  queue: Float32Array[] = [];
  queuedSamples = 0;
  holdL = 0;
  holdR = 0;
  outL = 0;
  outR = 0;
  primed = false;
  underruns = 0;
  concealedGaps = 0;
  lastArrival = 0;
  jitterMs = 0;
  concealMs = 0;
  resyncs = 0;
  trims = 0;
  sinceArrivalMs = 0;
  sinceResyncMs = Number.POSITIVE_INFINITY;
  xfadeLeft = 0;
  xfadeL = 0;
  xfadeR = 0;
  sampleRate: number;
  maxMs: number;
  rttMs = 0;

  constructor(sampleRate = 48000, maxMs = JITTER_CAP_MS) {
    this.sampleRate = sampleRate;
    this.maxMs = Math.max(JITTER_TARGET_MIN_MS, Math.min(JITTER_CAP_MS, maxMs));
  }

  setRtt(rttMs: number): void {
    this.rttMs = Math.max(0, rttMs);
  }

  fillMs(): number {
    if (this.sampleRate <= 0) return 0;
    return (this.queuedSamples / 2 / this.sampleRate) * 1000;
  }

  counters(): JitterCounters {
    return { underruns: this.underruns, concealedGaps: this.concealedGaps, bufferDepthMs: this.fillMs() };
  }

  push(stereo: Float32Array, now = Date.now()): void {
    if (!stereo || stereo.length < 2) return;
    if (this.lastArrival > 0) {
      const delta = Math.max(0, now - this.lastArrival);
      this.jitterMs = this.jitterMs * 0.8 + Math.abs(delta - 20) * 0.2;
      const next = jitterTargetMs(this.jitterMs, this.rttMs);
      this.targetMs = this.targetMs * 0.85 + next * 0.15;
    }
    this.lastArrival = now;
    this.sinceArrivalMs = 0;
    this.queue.push(stereo);
    this.queuedSamples += stereo.length;
    const maxSamples = Math.round(this.sampleRate * (this.maxMs / 1000)) * 2;
    if (this.queuedSamples > maxSamples) {
      const goal = Math.round(this.sampleRate * (Math.min(this.targetMs, JITTER_TRIM_CEILING_MS) / 1000)) * 2;
      this.trimHead(this.queuedSamples - goal);
    }
  }

  trimHead(excess: number): void {
    let remaining = Math.max(0, Math.floor(excess / 2) * 2);
    if (remaining === 0) return;
    while (remaining > 0 && this.queue.length) {
      const head = this.queue[0]!;
      if (head.length <= remaining) {
        remaining -= head.length;
        this.queuedSamples -= head.length;
        this.queue.shift();
      } else {
        this.queue[0] = head.subarray(remaining);
        this.queuedSamples -= remaining;
        remaining = 0;
      }
    }
    if (this.queuedSamples < 0) this.queuedSamples = 0;
    this.trims += 1;
    this.xfadeLeft = Math.round(this.sampleRate * (TRIM_FADE_MS / 1000));
    this.xfadeL = this.holdL;
    this.xfadeR = this.holdR;
  }

  pullFrame(): { left: number; right: number; concealed: boolean } {
    if (!this.primed) {
      if (this.fillMs() < this.targetMs) {
        return { left: 0, right: 0, concealed: false };
      }
      this.primed = true;
    }
    while (this.queue.length && this.queue[0] && this.queue[0].length < 2) this.queue.shift();
    const frame = this.queue[0];
    const step = 1000 / Math.max(1, this.sampleRate);
    this.sinceArrivalMs += step;
    this.sinceResyncMs += step;
    if (!frame) {
      this.underruns += 1;
      this.concealedGaps += 1;
      this.concealMs += step;
      this.holdL = concealHeldSample(this.holdL, this.concealMs);
      this.holdR = concealHeldSample(this.holdR, this.concealMs);
      if (shouldResyncAudio({ concealMs: this.concealMs, playbackStuckMs: 0, packetsArriving: this.sinceArrivalMs < AUDIO_ARRIVAL_MS, sinceLastResyncMs: this.sinceResyncMs })) {
        this.resync();
      }
      this.outL = this.holdL;
      this.outR = this.holdR;
      return { left: this.outL, right: this.outR, concealed: true };
    }
    this.concealMs = 0;
    this.holdL = frame[0] ?? 0;
    this.holdR = frame[1] ?? this.holdL;
    const rest = frame.subarray(2);
    if (rest.length === 0) this.queue.shift();
    else this.queue[0] = rest;
    this.queuedSamples -= 2;
    if (this.queuedSamples < 0) this.queuedSamples = 0;
    let left = this.holdL;
    let right = this.holdR;
    if (this.xfadeLeft > 0) {
      const w = this.xfadeLeft / Math.max(1, Math.round(this.sampleRate * (TRIM_FADE_MS / 1000)));
      left = left * (1 - w) + this.xfadeL * w;
      right = right * (1 - w) + this.xfadeR * w;
      this.xfadeLeft -= 1;
    }
    this.outL = left;
    this.outR = right;
    return { left, right, concealed: false };
  }

  resync(): void {
    this.queue = [];
    this.queuedSamples = 0;
    this.primed = false;
    this.holdL = 0;
    this.holdR = 0;
    this.outL = 0;
    this.outR = 0;
    this.concealMs = 0;
    this.xfadeLeft = 0;
    this.sinceResyncMs = 0;
    this.resyncs += 1;
  }
}

export function concealGap(prevL: number, prevR: number, nextL: number, nextR: number, frames: number): Float32Array {
  const out = new Float32Array(Math.max(0, frames) * 2);
  const n = Math.max(1, frames);
  for (let i = 0; i < frames; i += 1) {
    const t = (i + 1) / (n + 1);
    out[i * 2] = prevL + (nextL - prevL) * t;
    out[i * 2 + 1] = prevR + (nextR - prevR) * t;
  }
  return out;
}
