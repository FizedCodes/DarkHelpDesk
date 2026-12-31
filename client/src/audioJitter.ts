export const JITTER_TARGET_MIN_MS = 200;
export const JITTER_TARGET_MAX_MS = 300;
export const JITTER_START_MS = 220;
export const JITTER_CAP_MS = 300;
export const CONCEAL_FADE = 0.9;

export interface JitterCounters {
  underruns: number;
  concealedGaps: number;
  bufferDepthMs: number;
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
  primed = false;
  underruns = 0;
  concealedGaps = 0;
  lastArrival = 0;
  jitterMs = 0;
  sampleRate: number;
  maxMs: number;

  constructor(sampleRate = 48000, maxMs = JITTER_CAP_MS) {
    this.sampleRate = sampleRate;
    this.maxMs = Math.max(JITTER_TARGET_MIN_MS, Math.min(JITTER_CAP_MS, maxMs));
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
      const next = Math.max(JITTER_TARGET_MIN_MS, Math.min(JITTER_TARGET_MAX_MS, JITTER_TARGET_MIN_MS + this.jitterMs));
      this.targetMs = this.targetMs * 0.7 + next * 0.3;
    }
    this.lastArrival = now;
    this.queue.push(stereo);
    this.queuedSamples += stereo.length;
    const maxSamples = Math.round(this.sampleRate * (this.maxMs / 1000)) * 2;
    while (this.queuedSamples > maxSamples && this.queue.length > 1) {
      const dropped = this.queue.shift();
      if (!dropped) break;
      this.queuedSamples -= dropped.length;
    }
  }

  pullFrame(): { left: number; right: number; concealed: boolean } {
    if (!this.primed) {
      if (this.fillMs() < this.targetMs) {
        return { left: 0, right: 0, concealed: false };
      }
      this.primed = true;
    }
    while (this.queue.length && this.queue[0] && this.queuedSamples >= 0) {
      const frame = this.queue[0]!;
      if (frame.length >= 2) break;
      this.queue.shift();
    }
    const frame = this.queue[0];
    if (!frame || frame.length < 2) {
      this.underruns += 1;
      this.concealedGaps += 1;
      this.holdL *= CONCEAL_FADE;
      this.holdR *= CONCEAL_FADE;
      return { left: this.holdL, right: this.holdR, concealed: true };
    }
    this.holdL = frame[0] ?? 0;
    this.holdR = frame[1] ?? this.holdL;
    const rest = frame.subarray(2);
    if (rest.length === 0) this.queue.shift();
    else this.queue[0] = rest;
    this.queuedSamples -= 2;
    if (this.queuedSamples < 0) this.queuedSamples = 0;
    return { left: this.holdL, right: this.holdR, concealed: false };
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
