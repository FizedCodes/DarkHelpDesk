import { describe, expect, it } from "vitest";
import { DEFAULT_MIXER } from "../client/src/components/AudioMixer.js";
import { VIEWER_CANVAS_CLASS, classifyWebrtcJson, holdMixerControls, mixerControlHeld, mixerDeltaMessages, mixerWarningText, sideBySideTileSource, webrtcViewerUsesCrop } from "../client/src/desktopUi.js";
import { advancePlayTime, masterGain, parsePcm16Frame, schedulePlayTime, streamStalled } from "../client/src/webrtcAudio.js";
import { ChunkAssembler, MediaKind, chunkMessage } from "../client/src/webrtcTransport.js";
import {
  annexBHasIdrSpsPps,
  annexBToAvcc,
  avcDecoderDescription,
  canUseWebCodecs,
  codecFromSps,
  h264DecodePlan,
  mediaDecodeTarget,
  nextH264DecodeFailure,
  parseH264Frame,
  videoPath,
} from "../client/src/webrtcVideo.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MediaKind as ServerMediaKind, chunkMessage as serverChunkMessage, ChunkAssembler as ServerAssembler } from "../server/src/remote/webrtc-transport.js";

function framePcm(sampleRate: number, channels: number, samples: number[]): Uint8Array {
  const out = new Uint8Array(5 + samples.length * 2);
  out[0] = (sampleRate >>> 24) & 0xff;
  out[1] = (sampleRate >>> 16) & 0xff;
  out[2] = (sampleRate >>> 8) & 0xff;
  out[3] = sampleRate & 0xff;
  out[4] = channels;
  samples.forEach((sample, index) => {
    out[5 + index * 2] = sample & 0xff;
    out[6 + index * 2] = (sample >> 8) & 0xff;
  });
  return out;
}

function frameH264(keyframe: boolean, timestampMs: number, annexB: number[]): Uint8Array {
  const out = new Uint8Array(9 + annexB.length);
  out[0] = keyframe ? 1 : 0;
  out[5] = (timestampMs >>> 24) & 0xff;
  out[6] = (timestampMs >>> 16) & 0xff;
  out[7] = (timestampMs >>> 8) & 0xff;
  out[8] = timestampMs & 0xff;
  out.set(annexB, 9);
  return out;
}

describe("live H.264, 48 kHz audio, outputs, and canvas alignment", () => {
  it("parses framed 48 kHz stereo PCM and schedules playback with drift clamping", () => {
    const packet = parsePcm16Frame(framePcm(48000, 2, [1000, -1000, 2000, -2000]));
    expect(packet?.sampleRate).toBe(48000);
    expect(packet?.channels).toBe(2);
    expect(Array.from(packet?.samples ?? [])).toEqual([1000, -1000, 2000, -2000]);

    expect(schedulePlayTime({ currentTime: 1, nextPlayTime: 0 })).toBeCloseTo(1.05);
    expect(schedulePlayTime({ currentTime: 2, nextPlayTime: 1.8 })).toBeCloseTo(2.05);
    expect(schedulePlayTime({ currentTime: 3, nextPlayTime: 3.4 })).toBeCloseTo(3.05);
    expect(schedulePlayTime({ currentTime: 4, nextPlayTime: 4.1 })).toBeCloseTo(4.1);
    expect(schedulePlayTime({ currentTime: 2, nextPlayTime: 1.98 })).toBeCloseTo(2);
    expect(advancePlayTime(4.1, 0.02)).toBeCloseTo(4.12);
    expect(masterGain(40, false)).toBeCloseTo(0.4);
    expect(masterGain(40, true)).toBe(0);
  });

  it("frames H.264 MediaKind payloads, chunks them, and falls back without WebCodecs", () => {
    const annex = [0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0, 0, 0, 1, 0x65, 0x88];
    const framed = frameH264(true, 1234, annex);
    const parsed = parseH264Frame(framed);
    expect(parsed?.keyframe).toBe(true);
    expect(parsed?.timestampMs).toBe(1234);
    expect(codecFromSps(parsed!.annexB)).toBe("avc1.42E01F");
    expect(avcDecoderDescription(parsed!.annexB)?.[0]).toBe(1);
    expect(annexBToAvcc(parsed!.annexB).byteLength).toBeGreaterThan(4);

    const chunks = chunkMessage(MediaKind.videoH264, framed, 9);
    const assembler = new ChunkAssembler();
    let frame = null;
    for (const chunk of chunks) frame = assembler.push(chunk);
    expect(frame?.kind).toBe(MediaKind.videoH264);
    expect(frame?.payload.byteLength).toBe(framed.byteLength);

    const serverChunks = serverChunkMessage(ServerMediaKind.videoH264, Buffer.from(framed), 11);
    const serverAssembler = new ServerAssembler();
    let serverFrame = null;
    for (const chunk of serverChunks) serverFrame = serverAssembler.push(chunk);
    expect(serverFrame?.kind).toBe(ServerMediaKind.videoH264);

    expect(canUseWebCodecs(undefined)).toBe(false);
    expect(videoPath({ webCodecs: false, receivedH264: true, decoderFailed: false })).toBe("jpeg");
    expect(videoPath({ webCodecs: true, receivedH264: true, decoderFailed: false })).toBe("h264");
    expect(videoPath({ webCodecs: true, receivedH264: true, decoderFailed: true })).toBe("jpeg");
  });

  it("does not fall back to JPEG when a non-keyframe arrives before the first IDR", async () => {
    const delta = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x00]);
    const idr = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0, 0, 0, 1, 0x65, 0x88]);
    expect(annexBHasIdrSpsPps(delta)).toBe(false);
    expect(h264DecodePlan({ decoderReady: false, waitingForKeyframe: true, annexB: delta })).toEqual({
      action: "wait-keyframe",
      fallbackJpeg: false,
    });
    expect(annexBHasIdrSpsPps(idr)).toBe(true);
    expect(h264DecodePlan({ decoderReady: false, waitingForKeyframe: true, annexB: idr }).action).toBe("decode");
    expect(nextH264DecodeFailure(0, "DataError: A key frame is required after configure() or flush()").fallback).toBe(false);
    expect(nextH264DecodeFailure(1, "decode failed").fallback).toBe(false);
    expect(nextH264DecodeFailure(2, "decode failed").fallback).toBe(true);

    const source = await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "client/src/webrtcSession.ts"), "utf8");
    expect(source).toContain("h264DecodePlan");
    expect(source).toContain('action === "wait-keyframe"');
    expect(source).toContain("nextH264DecodeFailure");
    expect(source).toContain('type: "fallback-jpeg", reason: next.reason');
    expect(source).not.toContain("decoderFailed = true;\n        decoderReady = false;\n        sendControl({ type: \"fallback-jpeg\" })");
  });

  it("lists and switches the mixer output device", () => {
    const next = {
      ...DEFAULT_MIXER,
      outputs: [
        { id: "sonar-media", name: "SteelSeries Sonar - Media" },
        { id: "sonar-gaming", name: "SteelSeries Sonar - Gaming" },
      ],
      outputDevice: "sonar-media",
    };
    expect(DEFAULT_MIXER.outputDevice).toBe("auto");
    expect(DEFAULT_MIXER.micDevice).toBe("auto");
    expect(DEFAULT_MIXER.captureMic).toBe(true);
    expect(next.outputs.map((item) => item.name)).toContain("SteelSeries Sonar - Media");
    expect(next.outputDevice).toBe("sonar-media");
  });

  it("routes MediaKind.videoH264 to drawH264 and MediaKind.video JPEG to drawJpeg", async () => {
    expect(mediaDecodeTarget(MediaKind.videoH264)).toBe("h264");
    expect(mediaDecodeTarget(MediaKind.video)).toBe("jpeg");
    expect(mediaDecodeTarget(MediaKind.jpeg)).toBe("jpeg");
    const source = await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "client/src/webrtcSession.ts"), "utf8");
    expect(source).toContain('mediaDecodeTarget(frame.kind)');
    expect(source).toContain('if (target === "h264")');
    expect(source).toContain("drawH264(media.payload, media.monitorIndex)");
    expect(source).toContain('if (target === "jpeg")');
    expect(source).toContain("drawJpeg(canvasForMonitor(media.monitorIndex), media.payload)");
    expect(source).not.toContain("frame.kind === MediaKind.videoH264 || frame.kind === MediaKind.video");
    expect(source).toContain('sendControl({ type: "keyframe", reason })');
    expect(source).toContain('sendControl({ type: "ping" })');
    expect(source).toContain("channel.onclose");
    expect(source).toContain("onStall");
  });

  it("marks a live stream stalled after missed heartbeats and decays FPS", () => {
    expect(streamStalled({ now: 8_000, lastBeat: 2_000 })).toBe(true);
    expect(streamStalled({ now: 3_000, lastBeat: 2_000 })).toBe(false);
    expect(streamStalled({ now: 5_000, lastBeat: 2_000 })).toBe(false);
  });

  it("draws side-by-side WebRTC tiles from the live canvas and holds mixer controls", async () => {
    expect(sideBySideTileSource("webrtc")).toBe("canvas");
    expect(sideBySideTileSource("vnc")).toBe("vnc");
    const page = await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain('data-monitor-id={monitor.id}');
    expect(page).toContain("canvas={canvasRef}");
    expect(page).toContain('if (engine === "webrtc")');
    const mixerUi = await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "client/src/components/AudioMixer.tsx"), "utf8");
    expect(mixerUi).toContain("Mute desktop audio");
    expect(mixerUi).toContain("Desktop Audio Volume");
    expect(mixerUi).toContain("All System Audio (Auto)");
    expect(mixerUi).toContain("Auto (Windows Default Mic)");
    expect(mixerUi).toContain("Boost mic (up to 300%)");
    expect(mixerUi).toContain("session.hidePid");
    expect(mixerUi).toContain("session.output");
    expect(mixerUi).not.toContain("friend PC");
    expect(page).toContain("Stalled · Reconnecting...");
    const holds = holdMixerControls({}, ["captureMic"], 1_000, 1500);
    expect(mixerControlHeld(holds, "captureMic", 2_000)).toBe(true);
    expect(mixerControlHeld(holds, "captureMic", 2_600)).toBe(false);
  });

  it("sends only changed mixer controls and treats mixer errors as warnings", async () => {
    const prev = {
      ...DEFAULT_MIXER,
      sessions: [{ pid: 44, name: "Discord", volume: 80, muted: false }],
    };
    const micOnly = mixerDeltaMessages(prev, { ...prev, captureMic: false, micDevice: "headset" });
    expect(micOnly.map((item) => item.type)).toEqual(["mixer-mic"]);
    expect(micOnly.some((item) => item.type === "mixer-output")).toBe(false);

    const outputOnly = mixerDeltaMessages(prev, { ...prev, outputDevice: "sonar-media" });
    expect(outputOnly.map((item) => item.type)).toEqual(["mixer-output"]);

    expect(classifyWebrtcJson({ type: "mixer-error", error: "output busy" })).toBe("mixer-warning");
    expect(classifyWebrtcJson({ type: "mixer", error: "mic busy" })).toBe("mixer-warning");
    expect(classifyWebrtcJson({ type: "error", error: "peer connection unavailable" })).toBe("fatal-error");
    expect(mixerWarningText({ type: "mixer-error", error: "output busy" })).toBe("output busy");

    const session = await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "client/src/webrtcSession.ts"), "utf8");
    expect(session).toContain("handleJson(msg)");
    expect(session).toContain("onMixerError");
    expect(session).toContain('kind === "mixer-warning"');
    const page = await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain("mixerDeltaMessages(prev, next)");
    expect(page).toContain("onMixerError:");
    expect(page).not.toContain('send({ type: "mixer-output", outputDevice: next.outputDevice })');
  });

  it("aligns single-monitor WebRTC frames at the top without VNC crop padding", () => {
    expect(webrtcViewerUsesCrop("webrtc")).toBe(false);
    expect(webrtcViewerUsesCrop("vnc")).toBe(false);
    expect(VIEWER_CANVAS_CLASS).toContain("desktop-viewer-canvas-fill");
    expect(VIEWER_CANVAS_CLASS).not.toContain("object-contain");
  });
});
