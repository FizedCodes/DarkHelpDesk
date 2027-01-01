import {
  desktopAudioState,
  ensureIosPlaybackElement,
  playHtmlAudioSync,
  releaseIosPlaybackElement,
  shouldUseHtmlAudioPlayback,
} from "./desktopAudio";
import { type JitterCounters } from "./audioJitter";
import { featureFlags } from "./featureFlags";

export interface PcmPacket {
  sampleRate: number;
  channels: number;
  samples: Int16Array;
}

export function parsePcm16Frame(payload: Uint8Array): PcmPacket | null {
  if (payload.byteLength < 5) return null;
  const sampleRate = ((payload[0] ?? 0) << 24) | ((payload[1] ?? 0) << 16) | ((payload[2] ?? 0) << 8) | (payload[3] ?? 0);
  const channels = payload[4] ?? 0;
  if (sampleRate < 8000 || sampleRate > 96000 || (channels !== 1 && channels !== 2)) return null;
  const bytes = payload.subarray(5);
  if (bytes.byteLength < channels * 2 || bytes.byteLength % (channels * 2) !== 0) return null;
  const samples = new Int16Array(bytes.byteLength / 2);
  for (let i = 0; i < samples.length; i += 1) {
    const lo = bytes[i * 2] ?? 0;
    const hi = bytes[i * 2 + 1] ?? 0;
    samples[i] = (hi << 8) | lo;
    if (samples[i]! >= 0x8000) samples[i] = samples[i]! - 0x10000;
  }
  return { sampleRate, channels, samples };
}

const IMA_INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];
const IMA_STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166,
  1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845,
  8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];

interface AdpcmState {
  pred: number;
  index: number;
}

function clampIndex(index: number): number {
  if (index < 0) return 0;
  if (index > 88) return 88;
  return index;
}

function clampPred(pred: number): number {
  if (pred > 32767) return 32767;
  if (pred < -32768) return -32768;
  return pred;
}

function encodeNibble(sample: number, state: AdpcmState): number {
  const step = IMA_STEP_TABLE[state.index] ?? 7;
  let diff = sample - state.pred;
  let nibble = 0;
  if (diff < 0) {
    nibble = 8;
    diff = -diff;
  }
  let vpdiff = step >> 3;
  if (diff >= step) {
    nibble |= 4;
    diff -= step;
    vpdiff += step;
  }
  if (diff >= step >> 1) {
    nibble |= 2;
    diff -= step >> 1;
    vpdiff += step >> 1;
  }
  if (diff >= step >> 2) {
    nibble |= 1;
    vpdiff += step >> 2;
  }
  state.pred = clampPred(nibble & 8 ? state.pred - vpdiff : state.pred + vpdiff);
  state.index = clampIndex(state.index + (IMA_INDEX_TABLE[nibble] ?? 0));
  return nibble;
}

function decodeNibble(nibble: number, state: AdpcmState): number {
  const step = IMA_STEP_TABLE[state.index] ?? 7;
  let vpdiff = step >> 3;
  if (nibble & 4) vpdiff += step;
  if (nibble & 2) vpdiff += step >> 1;
  if (nibble & 1) vpdiff += step >> 2;
  state.pred = clampPred(nibble & 8 ? state.pred - vpdiff : state.pred + vpdiff);
  state.index = clampIndex(state.index + (IMA_INDEX_TABLE[nibble & 0x0f] ?? 0));
  return state.pred;
}

export function encodeAdpcmFrame(sampleRate: number, channels: number, samples: ArrayLike<number>): Uint8Array {
  const ch = channels === 1 ? 1 : 2;
  const frames = Math.max(1, Math.floor(samples.length / ch));
  const header = 5 + ch * 3;
  const nibbleCount = frames > 1 ? (frames - 1) * ch : 0;
  const out = new Uint8Array(header + Math.ceil(nibbleCount / 2));
  out[0] = (sampleRate >>> 24) & 0xff;
  out[1] = (sampleRate >>> 16) & 0xff;
  out[2] = (sampleRate >>> 8) & 0xff;
  out[3] = sampleRate & 0xff;
  out[4] = ch;
  const states: AdpcmState[] = [];
  for (let channel = 0; channel < ch; channel += 1) {
    const pred = samples[channel] ?? 0;
    states.push({ pred, index: 0 });
    const offset = 5 + channel * 3;
    out[offset] = pred & 0xff;
    out[offset + 1] = (pred >> 8) & 0xff;
    out[offset + 2] = 0;
  }
  let nibbleAt = 0;
  for (let frame = 1; frame < frames; frame += 1) {
    for (let channel = 0; channel < ch; channel += 1) {
      const nibble = encodeNibble(samples[frame * ch + channel] ?? 0, states[channel]!);
      const packedAt = header + (nibbleAt >> 1);
      if ((nibbleAt & 1) === 0) out[packedAt] = nibble;
      else out[packedAt] = (out[packedAt] ?? 0) | (nibble << 4);
      nibbleAt += 1;
    }
  }
  return out;
}

export function decodeAdpcmFrame(payload: Uint8Array): PcmPacket | null {
  if (payload.byteLength < 8) return null;
  const sampleRate = ((payload[0] ?? 0) << 24) | ((payload[1] ?? 0) << 16) | ((payload[2] ?? 0) << 8) | (payload[3] ?? 0);
  const channels = payload[4] ?? 0;
  if (sampleRate < 8000 || sampleRate > 96000 || (channels !== 1 && channels !== 2)) return null;
  const header = 5 + channels * 3;
  if (payload.byteLength < header) return null;
  const states: AdpcmState[] = [];
  for (let channel = 0; channel < channels; channel += 1) {
    const offset = 5 + channel * 3;
    const lo = payload[offset] ?? 0;
    const hi = payload[offset + 1] ?? 0;
    let pred = (hi << 8) | lo;
    if (pred >= 0x8000) pred -= 0x10000;
    states.push({ pred, index: clampIndex(payload[offset + 2] ?? 0) });
  }
  const packed = payload.subarray(header);
  const nibbleCount = packed.byteLength * 2;
  let frames = 1 + Math.floor(nibbleCount / channels);
  const twenty = Math.floor(sampleRate / 50);
  if (twenty > 1 && twenty <= frames) frames = twenty;
  const samples = new Int16Array(frames * channels);
  for (let channel = 0; channel < channels; channel += 1) {
    samples[channel] = states[channel]!.pred;
  }
  let nibbleAt = 0;
  for (let frame = 1; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const packedAt = nibbleAt >> 1;
      if (packedAt >= packed.byteLength) return { sampleRate, channels, samples: samples.subarray(0, frame * channels) };
      const value = packed[packedAt] ?? 0;
      const nibble = (nibbleAt & 1) === 0 ? value & 0x0f : value >> 4;
      samples[frame * channels + channel] = decodeNibble(nibble, states[channel]!);
      nibbleAt += 1;
    }
  }
  return { sampleRate, channels, samples };
}

export function schedulePlayTime(options: {
  currentTime: number;
  nextPlayTime: number;
  startLead?: number;
  maxDrift?: number;
  jitterHold?: number;
}): number {
  const lead = options.startLead ?? 0.05;
  const maxDrift = options.maxDrift ?? 0.25;
  const jitterHold = options.jitterHold ?? 0.04;
  if (!Number.isFinite(options.nextPlayTime) || options.nextPlayTime <= 0) {
    return options.currentTime + lead;
  }
  if (options.nextPlayTime < options.currentTime) {
    const late = options.currentTime - options.nextPlayTime;
    if (late <= jitterHold) return options.currentTime;
    return options.currentTime + lead;
  }
  if (options.nextPlayTime - options.currentTime > maxDrift) {
    return options.currentTime + lead;
  }
  return options.nextPlayTime;
}

export const STALL_TIMEOUT_MS = 6000;
export const DECODE_STALL_TIMEOUT_MS = 10_000;

export function streamStalled(options: { now: number; lastBeat: number; timeoutMs?: number }): boolean {
  if (options.lastBeat <= 0) return false;
  return options.now - options.lastBeat >= (options.timeoutMs ?? STALL_TIMEOUT_MS);
}

export function videoStalled(options: { now: number; lastVideo: number; timeoutMs?: number }): boolean {
  if (options.lastVideo <= 0) return false;
  return options.now - options.lastVideo >= (options.timeoutMs ?? DECODE_STALL_TIMEOUT_MS);
}

export const ICE_GRACE_MS = 2750;

export function iceStateNeedsGrace(state: string): boolean {
  return state === "disconnected";
}

export function iceStateFailed(state: string): boolean {
  return state === "failed";
}

export function advancePlayTime(nextPlayTime: number, duration: number): number {
  return nextPlayTime + Math.max(0, duration);
}

export function masterGain(volume: number, muted: boolean): number {
  if (muted) return 0;
  return Math.max(0, Math.min(1, volume / 100));
}

export interface PcmPlayer {
  play: (packet: PcmPacket) => void;
  close: () => void;
  flush?: () => void;
  lastStart?: () => number;
}

export type DesktopAudioPlayerMode = "Buffer" | "Worklet";

export interface DesktopAudioDiagnostics {
  packetsPerSec: number;
  peakLevel: number;
  contextState: string;
  playerMode: DesktopAudioPlayerMode;
}

const audioPacketTimes: number[] = [];
let audioPeakLevel = 0;
let audioPlayerMode: DesktopAudioPlayerMode = "Buffer";
let audioContextState = "missing";

export function shouldPreferBufferAudioPlayer(
  userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent,
  maxTouchPoints = typeof navigator === "undefined" ? 0 : navigator.maxTouchPoints,
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
): boolean {
  const ua = userAgent || "";
  const touchPoints = Number.isFinite(maxTouchPoints) ? maxTouchPoints : 0;
  const iPhoneOrIPad = /iPhone|iPad|iPod/i.test(ua);
  const iPadOsDesktopUa = (/Macintosh/i.test(ua) || /MacIntel/i.test(platform || "")) && touchPoints > 1;
  const webkitSafari = /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|FxiOS|EdgiOS|OPiOS|Android/i.test(ua);
  return iPhoneOrIPad || iPadOsDesktopUa || webkitSafari;
}

export function clientLocalGain(localMuted: boolean): number {
  return localMuted ? 0 : 1;
}

export function pcmPeakPercent(packet: PcmPacket): number {
  let peak = 0;
  for (let i = 0; i < packet.samples.length; i += 1) {
    const value = Math.abs(packet.samples[i] ?? 0);
    if (value > peak) peak = value;
  }
  return Math.max(0, Math.min(100, Math.round((peak / 32768) * 100)));
}

export function noteDesktopAudioPacket(packet: PcmPacket, now = Date.now()): void {
  audioPacketTimes.push(now);
  while (audioPacketTimes.length > 0 && now - (audioPacketTimes[0] ?? now) > 1000) audioPacketTimes.shift();
  audioPeakLevel = pcmPeakPercent(packet);
}

export function setDesktopAudioPlayerMode(mode: DesktopAudioPlayerMode): void {
  audioPlayerMode = mode;
}

export function setDesktopAudioContextState(state: string): void {
  audioContextState = state || "missing";
}

export function resetDesktopAudioDiagnostics(): void {
  audioPacketTimes.length = 0;
  audioPeakLevel = 0;
  audioPlayerMode = "Buffer";
  audioContextState = "missing";
}

export function readDesktopAudioDiagnostics(now = Date.now()): DesktopAudioDiagnostics {
  while (audioPacketTimes.length > 0 && now - (audioPacketTimes[0] ?? now) > 1000) audioPacketTimes.shift();
  return {
    packetsPerSec: audioPacketTimes.length,
    peakLevel: audioPacketTimes.length === 0 ? 0 : audioPeakLevel,
    contextState: desktopAudioState() === "missing" ? audioContextState : desktopAudioState(),
    playerMode: audioPlayerMode,
  };
}

export function formatDesktopAudioDiagnostics(stats: DesktopAudioDiagnostics = readDesktopAudioDiagnostics()): string {
  if (stats.packetsPerSec <= 0) return "No audio packets from host";
  return `Audio: ${stats.contextState} · ${stats.playerMode} · ${stats.packetsPerSec} pkt/s · Peak ${stats.peakLevel}%`;
}

const PCM_WORKLET_NAME = "dhd-pcm-ring";
export const PCM_WORKLET_TARGET_MS = 100;
export const PCM_WORKLET_PRIME_MS = 50;
export const PCM_WORKLET_MAX_MS = 300;
export const PCM_DRIFT_MAX = 0.015;
export const PCM_UNDERRUN_FADE = 0.96;

export function fadeUnderrunHold(holdL: number, holdR: number): { holdL: number; holdR: number } {
  return { holdL: holdL * PCM_UNDERRUN_FADE, holdR: holdR * PCM_UNDERRUN_FADE };
}

export function pcmFillMs(queuedStereoSamples: number, sampleRate: number): number {
  if (sampleRate <= 0) return 0;
  return (queuedStereoSamples / 2 / sampleRate) * 1000;
}

export function pcmPlaybackRate(fillMs: number, targetMs = PCM_WORKLET_TARGET_MS): number {
  if (targetMs <= 0) return 1;
  const error = (fillMs - targetMs) / targetMs;
  const nudged = 1 + Math.max(-PCM_DRIFT_MAX, Math.min(PCM_DRIFT_MAX, error * 0.02));
  return nudged;
}

export function pcmShouldPlay(fillMs: number, primed: boolean, primeMs = PCM_WORKLET_PRIME_MS): boolean {
  if (primed) return true;
  return fillMs >= primeMs;
}

export interface PcmRingChunk {
  length: number;
  [index: number]: number;
}

export class PcmRingQueue {
  queue: PcmRingChunk[] = [];
  offset = 0;
  queuedSamples = 0;
  holdL = 0;
  holdR = 0;
  maxSamples: number;

  constructor(maxSamples: number) {
    this.maxSamples = Math.max(2, maxSamples);
  }

  push(chunk: PcmRingChunk): void {
    if (!chunk || chunk.length === 0) return;
    this.queue.push(chunk);
    this.queuedSamples += chunk.length;
    while (this.queuedSamples > this.maxSamples && this.queue.length > 1) {
      const dropped = this.queue.shift();
      if (!dropped) break;
      const wasFirstChunk = true;
      this.queuedSamples -= dropped.length - (wasFirstChunk ? this.offset : 0);
      this.offset = 0;
      if (this.queuedSamples < 0) this.queuedSamples = 0;
    }
  }

  flush(): void {
    this.queue = [];
    this.offset = 0;
    this.queuedSamples = 0;
  }

  pullFrame(): boolean {
    while (this.queue.length && this.offset >= (this.queue[0]?.length ?? 0)) {
      this.queue.shift();
      this.offset = 0;
    }
    const frame = this.queue[0];
    if (!frame) return false;
    this.holdL = frame[this.offset] || 0;
    this.holdR = frame[this.offset + 1] || this.holdL;
    this.offset += 2;
    this.queuedSamples -= 2;
    if (this.queuedSamples < 0) this.queuedSamples = 0;
    return true;
  }
}

export const PCM_WORKLET_SOURCE = `
class DhdPcmRingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.offset = 0;
    this.queuedSamples = 0;
    this.primed = false;
    this.frac = 0;
    this.holdL = 0;
    this.holdR = 0;
    this.targetSamples = Math.max(2, Math.round(sampleRate * 0.1) * 2);
    this.maxSamples = Math.max(this.targetSamples + 2, Math.round(sampleRate * 0.3) * 2);
    this.port.onmessage = (event) => {
      if (!event.data) return;
      if (event.data.flush) {
        this.queue = [];
        this.offset = 0;
        this.queuedSamples = 0;
        this.primed = false;
        this.holdL = 0;
        this.holdR = 0;
        return;
      }
      const chunk = event.data;
      this.queue.push(chunk);
      this.queuedSamples += chunk.length;
      while (this.queuedSamples > this.maxSamples && this.queue.length > 1) {
        const dropped = this.queue.shift();
        const wasFirstChunk = true;
        this.queuedSamples -= dropped.length - (wasFirstChunk ? this.offset : 0);
        this.offset = 0;
        if (this.queuedSamples < 0) this.queuedSamples = 0;
      }
    };
  }
  fillMs() {
    return (this.queuedSamples / 2 / sampleRate) * 1000;
  }
  playbackRate() {
    const error = (this.fillMs() - 100) / 100;
    const nudged = error * 0.02;
    if (nudged > 0.015) return 1.015;
    if (nudged < -0.015) return 0.985;
    return 1 + nudged;
  }
  pullFrame() {
    while (this.queue.length && this.offset >= this.queue[0].length) {
      this.queue.shift();
      this.offset = 0;
    }
    if (!this.queue.length) return false;
    const frame = this.queue[0];
    this.holdL = frame[this.offset] || 0;
    this.holdR = frame[this.offset + 1] || this.holdL;
    this.offset += 2;
    this.queuedSamples -= 2;
    if (this.queuedSamples < 0) this.queuedSamples = 0;
    return true;
  }
  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const left = output[0];
    const right = output[1] || output[0];
    if (!this.primed) {
      if (this.fillMs() < 50) {
        for (let i = 0; i < left.length; i += 1) {
          left[i] = 0;
          right[i] = 0;
        }
        return true;
      }
      this.primed = true;
    }
    const rate = this.playbackRate();
    for (let i = 0; i < left.length; i += 1) {
      this.frac += rate;
      while (this.frac >= 1) {
        if (!this.pullFrame()) {
          this.holdL *= 0.96;
          this.holdR *= 0.96;
        }
        this.frac -= 1;
      }
      left[i] = this.holdL;
      right[i] = this.holdR;
    }
    return true;
  }
}
registerProcessor("${PCM_WORKLET_NAME}", DhdPcmRingProcessor);
`;

export const PCM_WORKLET_JITTER_SOURCE = `
const DHD_XFADE_FRAMES = 240;
const DHD_STALL_MS = 1000;
const DHD_RESYNC_MIN_MS = 10000;
const DHD_ARRIVAL_MS = 200;
const DHD_TRIM_CEILING_MS = 150;
class DhdPcmJitterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.queuedSamples = 0;
    this.primed = false;
    this.holdL = 0;
    this.holdR = 0;
    this.outL = 0;
    this.outR = 0;
    this.targetMs = 100;
    this.jitterMs = 0;
    this.lastArrival = 0;
    this.underruns = 0;
    this.concealedGaps = 0;
    this.concealMs = 0;
    this.resyncs = 0;
    this.trims = 0;
    this.playedSamples = 0;
    this.lastPlayed = 0;
    this.stallSince = 0;
    this.lastResyncAt = -Infinity;
    this.xfadeLeft = 0;
    this.xfadeL = 0;
    this.xfadeR = 0;
    this.rttMs = 0;
    this.reportAt = 0;
    this.maxSamples = Math.round(sampleRate * 0.3) * 2;
    this.port.onmessage = (event) => {
      if (!event.data) return;
      if (event.data.flush) {
        this.clearQueue();
        return;
      }
      if (typeof event.data.rttMs === "number") {
        this.rttMs = event.data.rttMs;
        return;
      }
      const chunk = event.data;
      const now = currentTime * 1000;
      if (this.lastArrival > 0) {
        const delta = Math.max(0, now - this.lastArrival);
        this.jitterMs = this.jitterMs * 0.8 + Math.abs(delta - 20) * 0.2;
        const rtt = this.rttMs || 0;
        const stressed = this.jitterMs > 18 || rtt > 150;
        const next = stressed ? Math.max(80, Math.min(300, 80 + this.jitterMs + Math.min(140, rtt / 3))) : Math.max(40, Math.min(80, 40 + this.jitterMs));
        this.targetMs = this.targetMs * 0.85 + next * 0.15;
      }
      this.lastArrival = now;
      this.queue.push(chunk);
      this.queuedSamples += chunk.length;
      if (this.queuedSamples > this.maxSamples) {
        const goal = Math.round(sampleRate * Math.min(this.targetMs, DHD_TRIM_CEILING_MS) / 1000) * 2;
        this.trimHead(this.queuedSamples - goal);
      }
    };
  }
  trimHead(excess) {
    let remaining = Math.max(0, Math.floor(excess / 2) * 2);
    if (remaining === 0) return;
    while (remaining > 0 && this.queue.length) {
      const head = this.queue[0];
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
    this.xfadeLeft = DHD_XFADE_FRAMES;
    this.xfadeL = this.holdL;
    this.xfadeR = this.holdR;
  }
  clearQueue() {
    this.queue = [];
    this.queuedSamples = 0;
    this.primed = false;
    this.holdL = 0;
    this.holdR = 0;
    this.outL = 0;
    this.outR = 0;
    this.concealMs = 0;
    this.stallSince = 0;
    this.xfadeLeft = 0;
  }
  fillMs() {
    return (this.queuedSamples / 2 / sampleRate) * 1000;
  }
  pull() {
    while (this.queue.length && this.queue[0].length < 2) this.queue.shift();
    const frame = this.queue[0];
    if (!frame) {
      if (this.concealMs === 0) this.underruns += 1;
      this.concealedGaps += 1;
      this.concealMs += 1000 / sampleRate;
      if (this.concealMs >= 60) {
        this.holdL = 0;
        this.holdR = 0;
      } else {
        this.holdL *= 0.82;
        this.holdR *= 0.82;
      }
      this.outL = this.holdL;
      this.outR = this.holdR;
      return;
    }
    this.concealMs = 0;
    this.playedSamples += 2;
    this.holdL = frame[0] || 0;
    this.holdR = frame[1] || this.holdL;
    const rest = frame.subarray(2);
    if (rest.length === 0) this.queue.shift();
    else this.queue[0] = rest;
    this.queuedSamples -= 2;
    if (this.queuedSamples < 0) this.queuedSamples = 0;
    let l = this.holdL;
    let r = this.holdR;
    if (this.xfadeLeft > 0) {
      const w = this.xfadeLeft / DHD_XFADE_FRAMES;
      l = l * (1 - w) + this.xfadeL * w;
      r = r * (1 - w) + this.xfadeR * w;
      this.xfadeLeft -= 1;
    }
    this.outL = l;
    this.outR = r;
  }
  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const left = output[0];
    const right = output[1] || output[0];
    if (!this.primed) {
      if (this.fillMs() < this.targetMs) {
        for (let i = 0; i < left.length; i += 1) {
          left[i] = 0;
          right[i] = 0;
        }
        return true;
      }
      this.primed = true;
    }
    for (let i = 0; i < left.length; i += 1) {
      this.pull();
      left[i] = this.outL;
      right[i] = this.outR;
    }
    const now = currentTime * 1000;
    if (this.playedSamples === this.lastPlayed) {
      if (!this.stallSince) this.stallSince = now;
    } else {
      this.stallSince = 0;
      this.lastPlayed = this.playedSamples;
    }
    const arriving = this.lastArrival > 0 && now - this.lastArrival < DHD_ARRIVAL_MS;
    const stalled = arriving && ((this.stallSince && now - this.stallSince > DHD_STALL_MS) || this.concealMs > DHD_STALL_MS);
    if (stalled && now - this.lastResyncAt >= DHD_RESYNC_MIN_MS) {
      this.lastResyncAt = now;
      this.clearQueue();
      this.resyncs += 1;
      this.port.postMessage({ resync: true, underruns: this.underruns, concealedGaps: this.concealedGaps, bufferDepthMs: 0, resyncs: this.resyncs, concealmentMs: 0 });
    }
    this.reportAt += left.length;
    if (this.reportAt >= sampleRate / 4) {
      this.reportAt = 0;
      this.port.postMessage({
        underruns: this.underruns,
        concealedGaps: this.concealedGaps,
        bufferDepthMs: this.fillMs(),
        resyncs: this.resyncs,
        concealmentMs: this.concealMs,
      });
    }
    return true;
  }
}
registerProcessor("dhd-pcm-jitter", DhdPcmJitterProcessor);
`;

let viewerAudioCounters: JitterCounters = { underruns: 0, concealedGaps: 0, bufferDepthMs: 0 };
let viewerAudioRttMs = 0;
let viewerAudioPort: MessagePort | null = null;

export function noteViewerAudioRtt(rttMs: number): void {
  viewerAudioRttMs = Math.max(0, rttMs);
  try {
    viewerAudioPort?.postMessage({ rttMs: viewerAudioRttMs });
  } catch {
    // The worklet may already be closed.
  }
}

export function readViewerAudioCounters(): JitterCounters {
  return { ...viewerAudioCounters };
}

export function resetViewerAudioCounters(): void {
  viewerAudioCounters = { underruns: 0, concealedGaps: 0, bufferDepthMs: 0 };
}

export function pcmPacketToStereoFloat(packet: PcmPacket): Float32Array {
  const channels = packet.channels === 1 ? 1 : 2;
  const frames = Math.floor(packet.samples.length / channels);
  const out = new Float32Array(frames * 2);
  if (channels === 1) {
    for (let i = 0; i < frames; i += 1) {
      const sample = (packet.samples[i] ?? 0) / 32768;
      out[i * 2] = sample;
      out[i * 2 + 1] = sample;
    }
    return out;
  }
  for (let i = 0; i < frames * 2; i += 1) {
    out[i] = (packet.samples[i] ?? 0) / 32768;
  }
  return out;
}

export function pcmPacketToInterleaved(packet: PcmPacket): Float32Array {
  return pcmPacketToStereoFloat(packet);
}

export interface PcmResamplerState {
  pending: Float32Array;
  phase: number;
  inputRate: number;
}

export function createPcmResamplerState(): PcmResamplerState {
  return { pending: new Float32Array(0), phase: 0, inputRate: 0 };
}

export function resampleStereoToRate(
  stereo: Float32Array,
  inputRate: number,
  outputRate: number,
  state: PcmResamplerState = createPcmResamplerState(),
): Float32Array {
  if (stereo.length < 2 || inputRate <= 0 || outputRate <= 0) return new Float32Array(0);
  if (state.inputRate !== 0 && state.inputRate !== inputRate) {
    state.pending = new Float32Array(0);
    state.phase = 0;
  }
  state.inputRate = inputRate;
  const merged = new Float32Array(state.pending.length + stereo.length);
  merged.set(state.pending);
  merged.set(stereo, state.pending.length);
  if (inputRate === outputRate) {
    state.pending = new Float32Array(0);
    state.phase = 0;
    return merged;
  }
  const inFrames = Math.floor(merged.length / 2);
  if (inFrames < 2) {
    state.pending = merged;
    return new Float32Array(0);
  }
  const ratio = inputRate / outputRate;
  const emitted: number[] = [];
  while (state.phase + 1 < inFrames) {
    const i0 = Math.floor(state.phase);
    const i1 = i0 + 1;
    const frac = state.phase - i0;
    for (let ch = 0; ch < 2; ch += 1) {
      const a = merged[i0 * 2 + ch] ?? 0;
      const b = merged[i1 * 2 + ch] ?? a;
      emitted.push(a + (b - a) * frac);
    }
    state.phase += ratio;
  }
  const consumed = Math.floor(state.phase);
  state.pending = merged.subarray(consumed * 2);
  state.phase -= consumed;
  return Float32Array.from(emitted);
}

export function resamplePcmPacket(packet: PcmPacket, outputRate: number, state?: PcmResamplerState): Float32Array {
  return resampleStereoToRate(pcmPacketToStereoFloat(packet), packet.sampleRate, outputRate, state ?? createPcmResamplerState());
}

export function createBufferSourcePlayer(ctx: AudioContext, destination: AudioNode, alignTo?: () => number): PcmPlayer {
  let nextPlayTime = 0;
  let scheduledStart = 0;
  const sources = new Set<AudioBufferSourceNode>();
  const jitterOn = featureFlags().audioJitter;
  return {
    lastStart: () => scheduledStart,
    play: (packet) => {
      const framesCount = packet.samples.length / packet.channels;
      if (framesCount <= 0) return;
      const buffer = ctx.createBuffer(packet.channels, framesCount, packet.sampleRate);
      for (let channelIndex = 0; channelIndex < packet.channels; channelIndex += 1) {
        const channelData = new Float32Array(framesCount);
        for (let i = 0; i < framesCount; i += 1) {
          channelData[i] = (packet.samples[i * packet.channels + channelIndex] ?? 0) / 32768;
        }
        if (jitterOn && nextPlayTime > 0 && nextPlayTime < ctx.currentTime) {
          viewerAudioCounters.underruns += 1;
          viewerAudioCounters.concealedGaps += 1;
          const fade = Math.min(framesCount, Math.round(packet.sampleRate * 0.008));
          for (let i = 0; i < fade; i += 1) {
            channelData[i] = (channelData[i] ?? 0) * (i / Math.max(1, fade));
          }
        }
        buffer.copyToChannel(channelData, channelIndex);
      }
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(destination);
      sources.add(src);
      src.onended = () => sources.delete(src);
      const aligned = alignTo?.() ?? 0;
      if (aligned > ctx.currentTime) {
        nextPlayTime = aligned;
      } else {
        nextPlayTime = schedulePlayTime({
          currentTime: ctx.currentTime,
          nextPlayTime,
          startLead: jitterOn ? 0.12 : 0.08,
          jitterHold: jitterOn ? 0.12 : 0.08,
        });
      }
      scheduledStart = nextPlayTime;
      src.start(nextPlayTime);
      nextPlayTime = advancePlayTime(nextPlayTime, buffer.duration);
      if (jitterOn) {
        viewerAudioCounters.bufferDepthMs = Math.max(0, (nextPlayTime - ctx.currentTime) * 1000);
      }
    },
    flush: () => {
      for (const src of sources) {
        try {
          src.stop();
        } catch {
          // already stopped
        }
        try {
          src.disconnect();
        } catch {
          // ignore
        }
      }
      sources.clear();
      nextPlayTime = 0;
      viewerAudioCounters.bufferDepthMs = 0;
    },
    close: () => {
      for (const src of sources) {
        try {
          src.stop();
        } catch {
          // already stopped
        }
        try {
          src.disconnect();
        } catch {
          // ignore
        }
      }
      sources.clear();
    },
  };
}

export async function createWorkletPlayer(ctx: AudioContext, destination: AudioNode): Promise<PcmPlayer> {
  if (!ctx.audioWorklet || typeof AudioWorkletNode === "undefined") {
    throw new Error("AudioWorklet unavailable");
  }
  const jitterOn = featureFlags().audioJitter;
  const blob = new Blob([jitterOn ? PCM_WORKLET_JITTER_SOURCE : PCM_WORKLET_SOURCE], { type: "application/javascript" });
  const url = URL.createObjectURL(blob);
  try {
    await ctx.audioWorklet.addModule(url);
  } finally {
    URL.revokeObjectURL(url);
  }
  const node = new AudioWorkletNode(ctx, jitterOn ? "dhd-pcm-jitter" : PCM_WORKLET_NAME, { outputChannelCount: [2] });
  viewerAudioPort = node.port;
  const resampler = createPcmResamplerState();
  node.port.onmessage = (event) => {
    const data = event.data as JitterCounters | null;
    if (data && typeof data.underruns === "number") viewerAudioCounters = data;
    if (data && (data as { resync?: boolean }).resync) {
      resampler.pending = new Float32Array(0);
      resampler.phase = 0;
      try { console.info("audio resync"); } catch { /* ignore */ }
    }
  };
  node.connect(destination);
  if (viewerAudioRttMs > 0) noteViewerAudioRtt(viewerAudioRttMs);
  return {
    play: (packet) => {
      const resampled = resamplePcmPacket(packet, ctx.sampleRate, resampler);
      if (resampled.length > 0) node.port.postMessage(resampled);
    },
    flush: () => {
      try {
        node.port.postMessage({ flush: true });
      } catch {
        // ignore
      }
    },
    close: () => {
      try {
        node.port.postMessage(null);
      } catch {
        // ignore
      }
      try {
        node.disconnect();
      } catch {
        // ignore
      }
    },
  };
}

export interface HtmlAudioRoute {
  destination: AudioNode;
  usedHtmlAudio: boolean;
  mediaDest: MediaStreamAudioDestinationNode | null;
  audioEl: HTMLAudioElement | null;
  fallbackToDestination: () => void;
  cleanup: () => void;
}

export function canCreateMediaStreamDestination(ctx: AudioContext | null | undefined): boolean {
  return Boolean(ctx && typeof ctx.createMediaStreamDestination === "function");
}

export function connectGainThroughHtmlAudio(options: {
  ctx: AudioContext;
  gain: GainNode;
  audioEl?: HTMLAudioElement | null;
  preferHtmlAudio?: boolean;
}): HtmlAudioRoute {
  const preferHtml = options.preferHtmlAudio ?? shouldUseHtmlAudioPlayback();
  const fallback = () => {
    try {
      options.gain.disconnect();
    } catch {
      // ignore
    }
    try {
      options.gain.connect(options.ctx.destination);
    } catch {
      // ignore
    }
  };

  if (!preferHtml || !canCreateMediaStreamDestination(options.ctx)) {
    options.gain.connect(options.ctx.destination);
    return {
      destination: options.ctx.destination,
      usedHtmlAudio: false,
      mediaDest: null,
      audioEl: null,
      fallbackToDestination: fallback,
      cleanup: () => undefined,
    };
  }

  let mediaDest: MediaStreamAudioDestinationNode | null = null;
  try {
    mediaDest = options.ctx.createMediaStreamDestination();
  } catch {
    mediaDest = null;
  }
  const audioEl = options.audioEl ?? ensureIosPlaybackElement();
  if (!mediaDest || !audioEl) {
    options.gain.connect(options.ctx.destination);
    return {
      destination: options.ctx.destination,
      usedHtmlAudio: false,
      mediaDest: null,
      audioEl: null,
      fallbackToDestination: fallback,
      cleanup: () => undefined,
    };
  }

  options.gain.connect(mediaDest);
  try {
    audioEl.srcObject = mediaDest.stream;
  } catch {
    fallback();
    return {
      destination: options.ctx.destination,
      usedHtmlAudio: false,
      mediaDest: null,
      audioEl,
      fallbackToDestination: fallback,
      cleanup: () => undefined,
    };
  }

  const playResult = playHtmlAudioSync(audioEl);
  if (playResult && typeof playResult.catch === "function") {
    void playResult.catch(() => {
      fallback();
    });
  }

  return {
    destination: mediaDest,
    usedHtmlAudio: true,
    mediaDest,
    audioEl,
    fallbackToDestination: fallback,
    cleanup: () => {
      try {
        options.gain.disconnect();
      } catch {
        // ignore
      }
      try {
        mediaDest?.disconnect();
      } catch {
        // ignore
      }
      try {
        audioEl.pause();
      } catch {
        // ignore
      }
      try {
        audioEl.srcObject = null;
      } catch {
        // ignore
      }
      try {
        audioEl.remove();
      } catch {
        // ignore
      }
      releaseIosPlaybackElement();
    },
  };
}

export async function createDesktopAudioPlayer(ctx: AudioContext, destination: AudioNode): Promise<PcmPlayer> {
  if (shouldPreferBufferAudioPlayer()) {
    setDesktopAudioPlayerMode("Buffer");
    return createBufferSourcePlayer(ctx, destination);
  }
  try {
    const player = await createWorkletPlayer(ctx, destination);
    setDesktopAudioPlayerMode("Worklet");
    return player;
  } catch {
    setDesktopAudioPlayerMode("Buffer");
    return createBufferSourcePlayer(ctx, destination);
  }
}
