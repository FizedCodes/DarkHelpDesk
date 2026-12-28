import { describe, expect, it } from "vitest";
import { decodeAdpcmFrame, encodeAdpcmFrame } from "../client/src/webrtcAudio.js";
import { mediaDecodeTarget } from "../client/src/webrtcVideo.js";
import { MediaKind } from "../client/src/webrtcTransport.js";
import { PacketType } from "../server/src/remote/webrtc-protocol.js";
import { MediaKind as ServerMediaKind } from "../server/src/remote/webrtc-transport.js";

function sineStereo(frames: number): Int16Array {
  const out = new Int16Array(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * i) / 48) * 12000);
    out[i * 2] = sample;
    out[i * 2 + 1] = Math.round(sample / 2);
  }
  return out;
}

function snr(original: Int16Array, decoded: Int16Array): { snr: number; maxErr: number } {
  let errSq = 0;
  let sigSq = 0;
  let maxErr = 0;
  for (let i = 0; i < original.length; i += 1) {
    const diff = Math.abs((decoded[i] ?? 0) - (original[i] ?? 0));
    if (diff > maxErr) maxErr = diff;
    errSq += diff * diff;
    sigSq += (original[i] ?? 0) * (original[i] ?? 0);
  }
  return { snr: 10 * Math.log10(sigSq / (errSq + 1)), maxErr };
}

describe("IMA ADPCM audio", () => {
  it("round-trips stereo packets with ~4x compression and usable SNR", () => {
    const pcm = sineStereo(960);
    const encoded = encodeAdpcmFrame(48000, 2, pcm);
    const pcmBytes = 5 + pcm.length * 2;
    expect(encoded.byteLength * 3).toBeLessThan(pcmBytes);
    const decoded = decodeAdpcmFrame(encoded);
    expect(decoded?.sampleRate).toBe(48000);
    expect(decoded?.channels).toBe(2);
    expect(decoded?.samples.length).toBe(pcm.length);
    const quality = snr(pcm, decoded!.samples);
    expect(quality.snr).toBeGreaterThan(20);
  });

  it("round-trips mono packets and keeps each 20 ms frame self-contained", () => {
    const pcm = new Int16Array(960);
    for (let i = 0; i < pcm.length; i += 1) {
      pcm[i] = Math.round(Math.sin((2 * Math.PI * i) / 32) * 8000);
    }
    const encoded = encodeAdpcmFrame(48000, 1, pcm);
    const decoded = decodeAdpcmFrame(encoded);
    expect(decoded?.channels).toBe(1);
    expect(decoded?.samples.length).toBe(pcm.length);
    expect(decoded?.samples[0]).toBe(pcm[0]);

    const inverted = Int16Array.from(pcm, (sample) => -sample);
    const second = decodeAdpcmFrame(encodeAdpcmFrame(48000, 1, inverted));
    expect(second?.samples[0]).toBe(inverted[0]);
  });

  it("cuts a 24 kHz stereo 20 ms packet from 1925 bytes to about 490", () => {
    const pcm = sineStereo(480);
    const pcmBytes = 5 + pcm.length * 2;
    expect(pcmBytes).toBe(1925);
    const encoded = encodeAdpcmFrame(24000, 2, pcm);
    expect(encoded.byteLength).toBeGreaterThanOrEqual(480);
    expect(encoded.byteLength).toBeLessThanOrEqual(500);
    expect(decodeAdpcmFrame(encoded)?.samples.length).toBe(pcm.length);
  });

  it("keeps PCM MediaKind 3 and adds ADPCM MediaKind 6", () => {
    expect(PacketType.audio).toBe(3);
    expect(PacketType.audioADPCM).toBe(6);
    expect(MediaKind.audio).toBe(3);
    expect(MediaKind.audioADPCM).toBe(6);
    expect(ServerMediaKind.audioADPCM).toBe(6);
    expect(mediaDecodeTarget(MediaKind.audio)).toBe("audio");
    expect(mediaDecodeTarget(MediaKind.audioADPCM)).toBe("audio");
  });
});
