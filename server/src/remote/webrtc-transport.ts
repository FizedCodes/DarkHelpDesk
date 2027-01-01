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
  payload: Buffer;
}

export function chunkMessage(kind: number, payload: Buffer, messageId: number): Buffer[] {
  if (payload.length <= CHUNK_THRESHOLD) {
    return [encodeChunk(kind, messageId, 0, 1, payload)];
  }
  const total = Math.ceil(payload.length / CHUNK_PAYLOAD);
  const chunks: Buffer[] = [];
  for (let index = 0; index < total; index += 1) {
    const start = index * CHUNK_PAYLOAD;
    chunks.push(encodeChunk(kind, messageId, index, total, payload.subarray(start, start + CHUNK_PAYLOAD)));
  }
  return chunks;
}

export function encodeChunk(kind: number, messageId: number, index: number, total: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(14);
  header.write(CHUNK_MAGIC, 0, 4, "ascii");
  header[4] = kind;
  header.writeUInt32BE(messageId >>> 0, 5);
  header.writeUInt16BE(index, 9);
  header.writeUInt16BE(total, 11);
  header[13] = 0;
  return Buffer.concat([header, payload]);
}

export function isChunkPacket(data: Buffer): boolean {
  return data.length >= 14 && data.subarray(0, 4).toString("ascii") === CHUNK_MAGIC;
}

export class ChunkAssembler {
  private readonly pending = new Map<number, { kind: number; total: number; parts: Array<Buffer | undefined>; received: number }>();

  push(data: Buffer): MediaFrame | null {
    if (!isChunkPacket(data)) {
      if (data[0] === MediaKind.audio) return { kind: MediaKind.audio, payload: data.subarray(1) };
      if (data[0] === MediaKind.audioADPCM) return { kind: MediaKind.audioADPCM, payload: data.subarray(1) };
      if (data[0] === MediaKind.micAudio) return { kind: MediaKind.micAudio, payload: data.subarray(1) };
      if (data[0] === MediaKind.micADPCM) return { kind: MediaKind.micADPCM, payload: data.subarray(1) };
      return { kind: MediaKind.jpeg, payload: data };
    }
    const kind = data[4] ?? MediaKind.jpeg;
    const messageId = data.readUInt32BE(5);
    const index = data.readUInt16BE(9);
    const total = data.readUInt16BE(11);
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
    return { kind, payload: Buffer.concat(current.parts.map((part) => part ?? Buffer.alloc(0))) };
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

export function offerHasApplicationChannel(sdp: string | undefined): boolean {
  return Boolean(sdp && /m=application\s/i.test(sdp));
}
