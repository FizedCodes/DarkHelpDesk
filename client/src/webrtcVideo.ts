import { MediaKind } from "./webrtcTransport";

export interface H264Frame {
  keyframe: boolean;
  timestampMs: number;
  annexB: Uint8Array;
}

export function parseH264Frame(payload: Uint8Array): H264Frame | null {
  if (payload.byteLength < 10) return null;
  const timestampMs =
    (payload[1] ?? 0) * 2 ** 56 +
    (payload[2] ?? 0) * 2 ** 48 +
    (payload[3] ?? 0) * 2 ** 40 +
    (payload[4] ?? 0) * 2 ** 32 +
    (payload[5] ?? 0) * 2 ** 24 +
    (payload[6] ?? 0) * 2 ** 16 +
    (payload[7] ?? 0) * 2 ** 8 +
    (payload[8] ?? 0);
  return {
    keyframe: (payload[0] ?? 0) === 1,
    timestampMs,
    annexB: payload.subarray(9),
  };
}

export function splitAnnexB(data: Uint8Array): Uint8Array[] {
  const starts: { dataStart: number; codeStart: number }[] = [];
  for (let i = 0; i + 3 < data.length; i += 1) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      starts.push({ dataStart: i + 3, codeStart: i });
      i += 2;
    } else if (i + 4 < data.length && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
      starts.push({ dataStart: i + 4, codeStart: i });
      i += 3;
    }
  }
  const nals: Uint8Array[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]!.dataStart;
    const end = i + 1 < starts.length ? starts[i + 1]!.codeStart : data.length;
    if (end > start) nals.push(data.subarray(start, end));
  }
  return nals;
}

export function codecFromSps(annexB: Uint8Array): string {
  for (const nal of splitAnnexB(annexB)) {
    if ((nal[0]! & 0x1f) === 7 && nal.length >= 4) {
      const profile = nal[1]!.toString(16).padStart(2, "0");
      const compat = nal[2]!.toString(16).padStart(2, "0");
      const level = nal[3]!.toString(16).padStart(2, "0");
      return `avc1.${profile}${compat}${level}`.toUpperCase().replace("AVC1.", "avc1.");
    }
  }
  return "avc1.42E01F";
}

export function annexBToAvcc(annexB: Uint8Array): Uint8Array {
  const nals = splitAnnexB(annexB).filter((nal) => {
    const type = nal[0]! & 0x1f;
    return type !== 7 && type !== 8 && type !== 9;
  });
  const size = nals.reduce((sum, nal) => sum + 4 + nal.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const nal of nals) {
    out[offset] = (nal.length >>> 24) & 0xff;
    out[offset + 1] = (nal.length >>> 16) & 0xff;
    out[offset + 2] = (nal.length >>> 8) & 0xff;
    out[offset + 3] = nal.length & 0xff;
    out.set(nal, offset + 4);
    offset += 4 + nal.length;
  }
  return out;
}

export function avcDecoderDescription(annexB: Uint8Array): Uint8Array | null {
  const sps = splitAnnexB(annexB).find((nal) => (nal[0]! & 0x1f) === 7);
  const pps = splitAnnexB(annexB).find((nal) => (nal[0]! & 0x1f) === 8);
  if (!sps || !pps || sps.length < 4) return null;
  const out = new Uint8Array(11 + sps.length + pps.length);
  out[0] = 1;
  out[1] = sps[1]!;
  out[2] = sps[2]!;
  out[3] = sps[3]!;
  out[4] = 0xff;
  out[5] = 0xe1;
  out[6] = (sps.length >>> 8) & 0xff;
  out[7] = sps.length & 0xff;
  out.set(sps, 8);
  let offset = 8 + sps.length;
  out[offset] = 1;
  out[offset + 1] = (pps.length >>> 8) & 0xff;
  out[offset + 2] = pps.length & 0xff;
  out.set(pps, offset + 3);
  return out;
}

export const H264_DECODE_FAIL_LIMIT = 3;

export function annexBNalTypes(annexB: Uint8Array): number[] {
  return splitAnnexB(annexB).map((nal) => nal[0]! & 0x1f);
}

export function annexBHasIdrSpsPps(annexB: Uint8Array): boolean {
  const types = new Set(annexBNalTypes(annexB));
  return types.has(7) && types.has(8) && types.has(5);
}

export function h264DecodePlan(options: {
  decoderReady: boolean;
  waitingForKeyframe: boolean;
  annexB: Uint8Array;
}): { action: "wait-keyframe" | "decode"; fallbackJpeg: false } {
  if ((!options.decoderReady || options.waitingForKeyframe) && !annexBHasIdrSpsPps(options.annexB)) {
    return { action: "wait-keyframe", fallbackJpeg: false };
  }
  return { action: "decode", fallbackJpeg: false };
}

export function nextH264DecodeFailure(consecutive: number, reason: string): { consecutive: number; fallback: boolean; reason: string } {
  const next = consecutive + 1;
  return {
    consecutive: next,
    fallback: next >= H264_DECODE_FAIL_LIMIT,
    reason: reason || "VideoDecoder error",
  };
}

/** WebCodecs reports decode errors asynchronously, so a queued chunk is not a successful decode. */
export function h264DecodeFailureCount(consecutive: number, event: "queued" | "decoded" | "failed", reason = ""): number {
  if (event === "decoded") return 0;
  if (event === "failed") return nextH264DecodeFailure(consecutive, reason).consecutive;
  return consecutive;
}

export function avcDescriptionKey(description: Uint8Array | null | undefined): string {
  if (!description || description.byteLength === 0) return "";
  let key = "";
  for (let i = 0; i < description.byteLength; i += 1) {
    key += description[i]!.toString(16).padStart(2, "0");
  }
  return key;
}

export function shouldReuseH264Decoder(options: {
  decoderReady: boolean;
  configuredCodec: string;
  nextCodec: string;
  configuredDescriptionKey: string;
  nextDescriptionKey: string;
}): boolean {
  return (
    options.decoderReady &&
    options.configuredCodec === options.nextCodec &&
    options.configuredDescriptionKey === options.nextDescriptionKey
  );
}

export function canUseWebCodecs(videoDecoder: unknown = typeof VideoDecoder === "undefined" ? undefined : VideoDecoder): boolean {
  return typeof videoDecoder === "function";
}

export function videoPath(options: { webCodecs: boolean; receivedH264: boolean; decoderFailed: boolean }): "h264" | "jpeg" {
  if (options.webCodecs && options.receivedH264 && !options.decoderFailed) return "h264";
  return "jpeg";
}

export function mediaDecodeTarget(kind: number): "h264" | "jpeg" | "audio" | "json" | "other" {
  if (kind === MediaKind.json) return "json";
  if (kind === MediaKind.audio) return "audio";
  if (kind === MediaKind.videoH264) return "h264";
  if (kind === MediaKind.jpeg || kind === MediaKind.video) return "jpeg";
  return "other";
}
