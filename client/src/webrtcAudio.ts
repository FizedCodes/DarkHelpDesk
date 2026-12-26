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

export function advancePlayTime(nextPlayTime: number, duration: number): number {
  return nextPlayTime + Math.max(0, duration);
}

export function masterGain(volume: number, muted: boolean): number {
  if (muted) return 0;
  return Math.max(0, Math.min(1, volume / 100));
}
