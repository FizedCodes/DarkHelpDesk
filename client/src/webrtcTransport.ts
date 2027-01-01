export const CHUNK_MAGIC = "DHC1";
export const CHUNK_THRESHOLD = 64 * 1024;
export const CHUNK_PAYLOAD = 60 * 1024;
export const WS_FALLBACK_MS = 4500;
export const VIEWER_TIMEOUT_MS = 12000;
export const FIRST_FRAME_KEYFRAME_MS = 4000;

export const MediaKind = {
  json: 1,
  jpeg: 2,
  audio: 3,
  video: 4,
  videoH264: 5,
  audioADPCM: 6,
  videoH264Monitor: 7,
  jpegMonitor: 8,
  micAudio: 9,
  micADPCM: 10,
} as const;

export interface MediaFrame {
  kind: number;
  payload: Uint8Array;
}

export function chunkMessage(kind: number, payload: Uint8Array, messageId: number): Uint8Array[] {
  if (payload.length <= CHUNK_THRESHOLD) {
    return [encodeChunk(kind, messageId, 0, 1, payload)];
  }
  const total = Math.ceil(payload.length / CHUNK_PAYLOAD);
  const chunks: Uint8Array[] = [];
  for (let index = 0; index < total; index += 1) {
    const start = index * CHUNK_PAYLOAD;
    chunks.push(encodeChunk(kind, messageId, index, total, payload.subarray(start, start + CHUNK_PAYLOAD)));
  }
  return chunks;
}

export function encodeChunk(kind: number, messageId: number, index: number, total: number, payload: Uint8Array): Uint8Array {
  const header = new Uint8Array(14);
  header[0] = 0x44;
  header[1] = 0x48;
  header[2] = 0x43;
  header[3] = 0x31;
  header[4] = kind;
  header[5] = (messageId >>> 24) & 0xff;
  header[6] = (messageId >>> 16) & 0xff;
  header[7] = (messageId >>> 8) & 0xff;
  header[8] = messageId & 0xff;
  header[9] = (index >>> 8) & 0xff;
  header[10] = index & 0xff;
  header[11] = (total >>> 8) & 0xff;
  header[12] = total & 0xff;
  const out = new Uint8Array(14 + payload.length);
  out.set(header, 0);
  out.set(payload, 14);
  return out;
}

export function isChunkPacket(data: Uint8Array): boolean {
  return data.length >= 14 && data[0] === 0x44 && data[1] === 0x48 && data[2] === 0x43 && data[3] === 0x31;
}

export class ChunkAssembler {
  private readonly pending = new Map<number, { kind: number; total: number; parts: Array<Uint8Array | undefined>; received: number }>();

  push(data: Uint8Array): MediaFrame | null {
    if (!isChunkPacket(data)) {
      if (data[0] === MediaKind.audio) return { kind: MediaKind.audio, payload: data.subarray(1) };
      if (data[0] === MediaKind.audioADPCM) return { kind: MediaKind.audioADPCM, payload: data.subarray(1) };
      if (data[0] === MediaKind.micAudio) return { kind: MediaKind.micAudio, payload: data.subarray(1) };
      if (data[0] === MediaKind.micADPCM) return { kind: MediaKind.micADPCM, payload: data.subarray(1) };
      return { kind: MediaKind.jpeg, payload: data };
    }
    const kind = data[4] ?? MediaKind.jpeg;
    const messageId = ((data[5] ?? 0) << 24) | ((data[6] ?? 0) << 16) | ((data[7] ?? 0) << 8) | (data[8] ?? 0);
    const index = ((data[9] ?? 0) << 8) | (data[10] ?? 0);
    const total = ((data[11] ?? 0) << 8) | (data[12] ?? 0);
    const payload = data.subarray(14);
    if (total <= 1) return { kind, payload };
    const current = this.pending.get(messageId) ?? { kind, total, parts: Array.from({ length: total }), received: 0 };
    if (!current.parts[index]) {
      current.parts[index] = payload;
      current.received += 1;
    }
    this.pending.set(messageId, current);
    if (current.received < total) return null;
    this.pending.delete(messageId);
    const size = current.parts.reduce((sum, part) => sum + (part?.length ?? 0), 0);
    const joined = new Uint8Array(size);
    let offset = 0;
    for (const part of current.parts) {
      if (!part) continue;
      joined.set(part, offset);
      offset += part.length;
    }
    return { kind, payload: joined };
  }
}

export function shouldFallbackToWebSocket(options: {
  dataChannelOpen: boolean;
  elapsedMs: number;
  iceState?: string | null;
}): boolean {
  if (options.dataChannelOpen) return false;
  if (options.iceState === "failed" || options.iceState === "disconnected") return true;
  return options.elapsedMs >= WS_FALLBACK_MS;
}

export function viewerConnectTimedOut(options: { live: boolean; elapsedMs: number }): boolean {
  return !options.live && options.elapsedMs >= VIEWER_TIMEOUT_MS;
}

export function remoteDesktopProgressDetail(engine: "webrtc" | "vnc"): string {
  if (engine === "webrtc") {
    return "Checking WebRTC streamer → Using cached streamer or uploading → Starting hidden streamer task → Opening SSH relay → Connecting WebRTC viewer";
  }
  return "Checking VNC tools → Using cached VNC binaries or uploading → Starting temporary VNC service → Opening SSH tunnel → Connecting VNC viewer";
}
