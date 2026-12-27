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

export const STALL_TIMEOUT_MS = 2800;

export function streamStalled(options: { now: number; lastBeat: number; timeoutMs?: number }): boolean {
  if (options.lastBeat <= 0) return false;
  return options.now - options.lastBeat >= (options.timeoutMs ?? STALL_TIMEOUT_MS);
}

export function videoStalled(options: { now: number; lastVideo: number; timeoutMs?: number }): boolean {
  if (options.lastVideo <= 0) return false;
  return options.now - options.lastVideo >= (options.timeoutMs ?? STALL_TIMEOUT_MS);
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
}

const PCM_WORKLET_NAME = "dhd-pcm-ring";
export const PCM_WORKLET_MAX_MS = 200;
const PCM_WORKLET_SOURCE = `
class DhdPcmRingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.offset = 0;
    this.queuedSamples = 0;
    this.maxSamples = Math.max(2, Math.round(sampleRate * 0.2) * 2);
    this.port.onmessage = (event) => {
      if (!event.data) return;
      const chunk = event.data;
      this.queue.push(chunk);
      this.queuedSamples += chunk.length;
      while (this.queuedSamples > this.maxSamples && this.queue.length > 1) {
        const dropped = this.queue.shift();
        this.queuedSamples -= dropped.length;
        if (this.queue.length === 1) this.offset = 0;
        else if (this.offset >= (this.queue[0]?.length ?? 0)) this.offset = 0;
      }
    };
  }
  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const left = output[0];
    const right = output[1] || output[0];
    for (let i = 0; i < left.length; i += 1) {
      while (this.queue.length && this.offset >= this.queue[0].length) {
        this.queuedSamples -= this.queue[0].length;
        this.queue.shift();
        this.offset = 0;
      }
      if (!this.queue.length) {
        left[i] = 0;
        right[i] = 0;
        continue;
      }
      const frame = this.queue[0];
      left[i] = frame[this.offset] || 0;
      right[i] = frame[this.offset + 1] || left[i];
      this.offset += 2;
    }
    return true;
  }
}
registerProcessor("${PCM_WORKLET_NAME}", DhdPcmRingProcessor);
`;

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

export function createBufferSourcePlayer(ctx: AudioContext, destination: AudioNode): PcmPlayer {
  let nextPlayTime = 0;
  const sources = new Set<AudioBufferSourceNode>();
  return {
    play: (packet) => {
      const framesCount = packet.samples.length / packet.channels;
      if (framesCount <= 0) return;
      const buffer = ctx.createBuffer(packet.channels, framesCount, packet.sampleRate);
      for (let channelIndex = 0; channelIndex < packet.channels; channelIndex += 1) {
        const channelData = new Float32Array(framesCount);
        for (let i = 0; i < framesCount; i += 1) {
          channelData[i] = (packet.samples[i * packet.channels + channelIndex] ?? 0) / 32768;
        }
        buffer.copyToChannel(channelData, channelIndex);
      }
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(destination);
      sources.add(src);
      src.onended = () => sources.delete(src);
      nextPlayTime = schedulePlayTime({ currentTime: ctx.currentTime, nextPlayTime });
      src.start(nextPlayTime);
      nextPlayTime = advancePlayTime(nextPlayTime, buffer.duration);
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
  const blob = new Blob([PCM_WORKLET_SOURCE], { type: "application/javascript" });
  const url = URL.createObjectURL(blob);
  try {
    await ctx.audioWorklet.addModule(url);
  } finally {
    URL.revokeObjectURL(url);
  }
  const node = new AudioWorkletNode(ctx, PCM_WORKLET_NAME, { outputChannelCount: [2] });
  node.connect(destination);
  const resampler = createPcmResamplerState();
  return {
    play: (packet) => {
      const resampled = resamplePcmPacket(packet, ctx.sampleRate, resampler);
      if (resampled.length > 0) node.port.postMessage(resampled);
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

export async function createDesktopAudioPlayer(ctx: AudioContext, destination: AudioNode): Promise<PcmPlayer> {
  try {
    return await createWorkletPlayer(ctx, destination);
  } catch {
    return createBufferSourcePlayer(ctx, destination);
  }
}
