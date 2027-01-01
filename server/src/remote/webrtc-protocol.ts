export const WEBRTC_MAGIC = "DHD1";
export const WEBRTC_PORT = 5910;
export const WEBRTC_MAX_PACKET = 8 << 20;

export const PacketType = {
  json: 1,
  video: 2,
  audio: 3,
  jpeg: 4,
  audioADPCM: 6,
  videoMonitor: 7,
  jpegMonitor: 8,
  micAudio: 9,
  micADPCM: 10,
} as const;

export interface StreamerMessage {
  type: string;
  hidden?: boolean;
  sdp?: string;
  candidate?: unknown;
  monitor?: string;
  monitorIndex?: number;
  fps?: number;
  bitrate?: number;
  lowData?: boolean;
  sharpText?: boolean;
  viewOnly?: boolean;
  captureMic?: boolean;
  micDevice?: string;
  micVolume?: number;
  micBoost?: boolean;
  micAgc?: boolean;
  autoDuck?: boolean;
  voiceIsolation?: boolean;
  voiceIsolationMode?: string;
  rnnoiseAvailable?: boolean;
  detectedMic?: string;
  outputDevice?: string;
  master?: number;
  muted?: boolean;
  locked?: boolean;
  captureWarning?: string;
  body?: string;
  desktopPeak?: number;
  micPeak?: number;
  micPeakDb?: number;
  micGainDb?: number;
  audioSentPps?: number;
  pid?: number;
  volume?: number;
  x?: number;
  y?: number;
  button?: number;
  delta?: number;
  key?: string;
  down?: boolean;
  text?: string;
  error?: string;
  reason?: string;
  codec?: string;
  width?: number;
  height?: number;
  sessions?: Array<{ pid: number; name: string; volume: number; muted: boolean; output?: string; hidePid?: boolean; exe?: string; attachError?: string }>;
  mics?: Array<{ id: string; name: string }>;
  outputs?: Array<{ id: string; name: string }>;
  monitors?: Array<{ id: string; name: string; x: number; y: number; width: number; height: number; primary: boolean; adapterVendor?: number; internal?: boolean }>;
  encodePath?: string;
  capturePath?: string;
  streamerVersion?: string;
  streamerHash?: string;
  monitorPaths?: Record<string, string>;
  activeMonitor?: number;
  priorityMonitor?: number | null;
  priorityMode?: string;
  fpsCap?: Record<string, number>;
  idle?: Record<string, boolean>;
  monitorStats?: Record<string, { fps?: number; bitrateKbps?: number; idle?: boolean; encoder?: string; convertPath?: string }>;
  slowBy?: string;
  stageDiag?: Record<string, unknown>;
  featureFlags?: Record<string, boolean>;
  audioUnderruns?: number;
  audioConcealed?: number;
  audioBufferMs?: number;
}

export function encodePacket(kind: number, payload: Buffer): Buffer {
  if (payload.length > WEBRTC_MAX_PACKET) {
    throw new Error(`packet too large: ${payload.length}`);
  }
  const header = Buffer.alloc(9);
  header.write(WEBRTC_MAGIC, 0, 4, "ascii");
  header[4] = kind;
  header.writeUInt32BE(payload.length, 5);
  return Buffer.concat([header, payload]);
}

export function encodeJson(message: StreamerMessage): Buffer {
  return encodePacket(PacketType.json, Buffer.from(JSON.stringify(message), "utf8"));
}

export class PacketReader {
  private buffer = Buffer.alloc(0);

  push(chunk: Buffer): Array<{ kind: number; payload: Buffer }> {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const packets: Array<{ kind: number; payload: Buffer }> = [];
    while (this.buffer.length >= 9) {
      if (this.buffer.subarray(0, 4).toString("ascii") !== WEBRTC_MAGIC) {
        throw new Error("bad streamer packet magic");
      }
      const size = this.buffer.readUInt32BE(5);
      if (size > WEBRTC_MAX_PACKET) throw new Error("streamer packet too large");
      if (this.buffer.length < 9 + size) break;
      packets.push({ kind: this.buffer[4], payload: this.buffer.subarray(9, 9 + size) });
      this.buffer = this.buffer.subarray(9 + size);
    }
    return packets;
  }
}

export function defaultMicCapture(): boolean {
  return true;
}
