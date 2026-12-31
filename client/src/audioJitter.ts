export const JITTER_TARGET_MIN_MS = 40;
export const JITTER_TARGET_MAX_MS = 300;
export const JITTER_NORMAL_MAX_MS = 80;
export const JITTER_START_MS = 60;
export const JITTER_CAP_MS = 300;
export const CONCEAL_FADE = 0.82;
export const CONCEAL_LIMIT_MS = 60;
export const AUDIO_RESYNC_MS = 500;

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
  underrunMs: number;
  overflowMs: number;
  playbackStuckMs: number;
  packetsArriving: boolean;
}): boolean {
  if (options.concealMs > AUDIO_RESYNC_MS || options.underrunMs > AUDIO_RESYNC_MS || options.overflowMs > AUDIO_RESYNC_MS) return true;
  return options.packetsArriving && options.playbackStuckMs > AUDIO_RESYNC_MS;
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
  primed = false;
  underruns = 0;
  concealedGaps = 0;
  lastArrival = 0;
  jitterMs = 0;
  concealMs = 0;
  resyncs = 0;
  sampleRate: number;
  maxMs: number;
  rttMs = 0;
  overflowMs = 0;
  lastOverflowAt = 0;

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
    this.queue.push(stereo);
    this.queuedSamples += stereo.length;
    const maxSamples = Math.round(this.sampleRate * (this.maxMs / 1000)) * 2;
    let dropped = false;
    while (this.queuedSamples > maxSamples && this.queue.length > 1) {
      const oldest = this.queue.shift();
      if (!oldest) break;
      this.queuedSamples -= oldest.length;
      dropped = true;
    }
    if (dropped) {
      const elapsed = this.lastOverflowAt > 0 ? Math.max(1, now - this.lastOverflowAt) : 20;
      this.overflowMs += elapsed;
      this.lastOverflowAt = now;
    } else if (this.lastOverflowAt > 0 && now - this.lastOverflowAt > 250) {
      this.overflowMs = 0;
      this.lastOverflowAt = 0;
    }
    if (shouldResyncAudio({ concealMs: 0, underrunMs: 0, overflowMs: this.overflowMs, playbackStuckMs: 0, packetsArriving: true })) {
      this.resync();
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
      this.concealMs += 1000 / Math.max(1, this.sampleRate);
      this.holdL = concealHeldSample(this.holdL, this.concealMs);
      this.holdR = concealHeldSample(this.holdR, this.concealMs);
      if (shouldResyncAudio({ concealMs: this.concealMs, underrunMs: this.concealMs, overflowMs: 0, playbackStuckMs: 0, packetsArriving: false })) {
        this.resync();
      }
      return { left: this.holdL, right: this.holdR, concealed: true };
    }
    this.concealMs = 0;
    this.holdL = frame[0] ?? 0;
    this.holdR = frame[1] ?? this.holdL;
    const rest = frame.subarray(2);
    if (rest.length === 0) this.queue.shift();
    else this.queue[0] = rest;
    this.queuedSamples -= 2;
    if (this.queuedSamples < 0) this.queuedSamples = 0;
    return { left: this.holdL, right: this.holdR, concealed: false };
  }

  resync(): void {
    this.queue = [];
    this.queuedSamples = 0;
    this.primed = false;
    this.holdL = 0;
    this.holdR = 0;
    this.concealMs = 0;
    this.overflowMs = 0;
    this.lastOverflowAt = 0;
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
