import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { encodePacket, PacketType } from "../server/src/remote/webrtc-protocol.js";
import {
  AUDIO_WS_DROP_BYTES,
  decideAudioRoute,
  decideVideoSend,
  KEYFRAME_REQUEST_THROTTLE_MS,
  replaceViewerPair,
  VIDEO_DELTA_DROP_BYTES,
  VIDEO_KEYFRAME_DROP_BYTES,
  VIDEO_KEYFRAME_RESUME_BYTES,
  VIEWER_REPLACED_CODE,
} from "../server/src/remote/webrtc-backpressure.js";
import { ChunkAssembler, MediaKind } from "../server/src/remote/webrtc-transport.js";
import { AUDIO_WS_RETRY_MS, shouldRetryAudioSocket, webrtcViewerSocketUrl } from "../client/src/webrtcAudioChannel.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const streams: PassThrough[] = [];

vi.mock("../server/src/ssh/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/src/ssh/client.js")>();
  return {
    ...actual,
    openLoopbackForward: async () => {
      const stream = new PassThrough();
      streams.push(stream);
      return stream;
    },
  };
});

const { attachWebrtcBridge, createWebrtcWss, upgradeWebrtc } = await import("../server/src/remote/webrtc-bridge.js");
const { AuthService } = await import("../server/src/auth.js");

describe("audio WebSocket routing and video backpressure", () => {
  afterEach(() => {
    streams.length = 0;
  });

  it("routes audio MediaKind 3 and 6 to audioWs when open and falls back to videoWs", () => {
    expect(decideAudioRoute({ audioWsOpen: true, audioBufferedAmount: 0 })).toEqual({ target: "audio", drop: false });
    expect(decideAudioRoute({ audioWsOpen: false, audioBufferedAmount: 0 })).toEqual({ target: "video", drop: false });
    expect(decideAudioRoute({ audioWsOpen: true, audioBufferedAmount: AUDIO_WS_DROP_BYTES + 1 })).toEqual({
      target: "audio",
      drop: true,
    });
    expect(MediaKind.audio).toBe(3);
    expect(MediaKind.audioADPCM).toBe(6);
  });

  it("drops delta video above 256 KB, requests a throttled keyframe under 128 KB, and keeps keyframes through 1 MB", () => {
    const delta = decideVideoSend({
      kind: MediaKind.videoH264,
      payload: Uint8Array.of(0, 1, 2, 3),
      bufferedAmount: VIDEO_DELTA_DROP_BYTES + 1,
      state: { awaitingKeyframeAfterDrop: false, lastKeyframeRequestAt: 0 },
      now: 1_000,
    });
    expect(delta.drop).toBe(true);
    expect(delta.state.awaitingKeyframeAfterDrop).toBe(true);
    expect(delta.requestKeyframe).toBe(false);

    const jpeg = decideVideoSend({
      kind: MediaKind.jpeg,
      payload: Uint8Array.of(0xff, 0xd8),
      bufferedAmount: VIDEO_DELTA_DROP_BYTES + 1,
      state: { awaitingKeyframeAfterDrop: false, lastKeyframeRequestAt: 0 },
      now: 1_000,
    });
    expect(jpeg.drop).toBe(true);

    const drained = decideVideoSend({
      kind: MediaKind.videoH264,
      payload: Uint8Array.of(0),
      bufferedAmount: VIDEO_KEYFRAME_RESUME_BYTES - 1,
      state: delta.state,
      now: 1_000,
    });
    expect(drained.drop).toBe(true);
    expect(drained.requestKeyframe).toBe(true);

    const throttled = decideVideoSend({
      kind: MediaKind.videoH264,
      payload: Uint8Array.of(0),
      bufferedAmount: VIDEO_KEYFRAME_RESUME_BYTES - 1,
      state: drained.state,
      now: 1_000 + KEYFRAME_REQUEST_THROTTLE_MS - 1,
    });
    expect(throttled.requestKeyframe).toBe(false);

    const keyframe = decideVideoSend({
      kind: MediaKind.videoH264,
      payload: Uint8Array.of(1, 0, 0, 0),
      bufferedAmount: VIDEO_KEYFRAME_DROP_BYTES,
      state: throttled.state,
      now: 2_000,
    });
    expect(keyframe.drop).toBe(false);
    expect(keyframe.state.awaitingKeyframeAfterDrop).toBe(false);

    const stalledKey = decideVideoSend({
      kind: MediaKind.videoH264,
      payload: Uint8Array.of(1),
      bufferedAmount: VIDEO_KEYFRAME_DROP_BYTES + 1,
      state: { awaitingKeyframeAfterDrop: false, lastKeyframeRequestAt: 0 },
      now: 3_000,
    });
    expect(stalledKey.drop).toBe(true);
  });

  it("closes both previous videoWs and audioWs with 4009 when a viewer is replaced", () => {
    const closed: Array<{ id: string; code?: number; reason?: string }> = [];
    const makeSocket = (id: string) => ({
      OPEN: 1,
      readyState: 1,
      send: () => undefined,
      close: (code?: number, reason?: string) => {
        closed.push({ id, code, reason });
      },
    });
    const first = replaceViewerPair(undefined, makeSocket("video-1"));
    first.audioWs = makeSocket("audio-1");
    replaceViewerPair(first, makeSocket("video-2"));
    expect(closed).toEqual([
      { id: "video-1", code: VIEWER_REPLACED_CODE, reason: "replaced by another viewer" },
      { id: "audio-1", code: VIEWER_REPLACED_CODE, reason: "replaced by another viewer" },
    ]);
  });

  it("builds a companion audio socket URL and retries audio once while video stays open", async () => {
    expect(webrtcViewerSocketUrl({ protocol: "ws", host: "localhost:5173", sessionId: "sess 1" })).toBe(
      "ws://localhost:5173/ws/webrtc?sessionId=sess%201",
    );
    expect(webrtcViewerSocketUrl({ protocol: "wss", host: "lab.example", sessionId: "abc", audio: true })).toContain("channel=audio");
    expect(AUDIO_WS_RETRY_MS).toBe(1500);
    expect(shouldRetryAudioSocket({ sessionClosed: false, videoOpen: true, replaced: false, retriesUsed: 0 })).toBe(true);
    expect(shouldRetryAudioSocket({ sessionClosed: false, videoOpen: true, replaced: false, retriesUsed: 1 })).toBe(false);
    expect(shouldRetryAudioSocket({ sessionClosed: false, videoOpen: true, replaced: true, retriesUsed: 0 })).toBe(false);

    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    const audioChannel = await readFile(path.join(root, "client/src/webrtcAudioChannel.ts"), "utf8");
    const bridge = await readFile(path.join(root, "server/src/remote/webrtc-bridge.ts"), "utf8");
    const nodelay = await readFile(path.join(root, "server/src/remote/webrtc-backpressure.ts"), "utf8");
    expect(audioChannel).toContain("channel=audio");
    expect(session).toContain("AUDIO_WS_RETRY_MS");
    expect(session).toContain("handleAudioMedia");
    expect(bridge).toContain("enableTcpNoDelay");
    expect(nodelay).toContain("setNoDelay");
    expect(bridge).toContain('channel") === "audio"');
    expect(bridge).not.toContain("friend PC");
    expect(session).not.toContain("friend PC");
  });

  it("keeps the main viewer attached when the audio channel connects and routes live audio there", async () => {
    const harness = await startBridge();
    const video = await openViewer(harness.port);
    const audio = await openViewer(harness.port, true);
    expect(video.socket.readyState).toBe(WebSocket.OPEN);
    expect(audio.socket.readyState).toBe(WebSocket.OPEN);

    video.socket.send(JSON.stringify({ type: "transport", mode: "ws" }));
    await waitFor(() => video.messages.some((item) => typeof item === "string" && item.includes('"mode":"ws"')));
    await waitFor(() => streams.length === 1);

    streams[0]!.write(encodePacket(PacketType.audio, Buffer.from([0x11, 0x22, 0x33])));
    streams[0]!.write(encodePacket(PacketType.audioADPCM, Buffer.from([0x44, 0x55])));
    streams[0]!.write(encodePacket(PacketType.jpeg, Buffer.from([0xff, 0xd8, 0xff])));

    await waitFor(() => audio.frames.some((frame) => frame.kind === MediaKind.audio) && audio.frames.some((frame) => frame.kind === MediaKind.audioADPCM));
    expect(video.frames.some((frame) => frame.kind === MediaKind.audio || frame.kind === MediaKind.audioADPCM)).toBe(false);
    await waitFor(() => video.frames.some((frame) => frame.kind === MediaKind.jpeg));

    const videoClosed = waitClose(video.socket);
    const audioClosed = waitClose(audio.socket);
    const second = await openViewer(harness.port);
    expect((await videoClosed).code).toBe(4009);
    expect((await audioClosed).code).toBe(4009);
    expect(second.socket.readyState).toBe(WebSocket.OPEN);
    second.socket.close();
    await harness.close();
  });
});

async function startBridge() {
  const server = createServer();
  const wss = createWebrtcWss();
  const auth = new AuthService("", "test-secret");
  const sessions = {
    get: (id: string) => (id === "sess-1" ? { id, conn: {} } : undefined),
    markAttached: () => undefined,
    stop: async () => undefined,
    recoverConnection: async () => undefined,
  };
  attachWebrtcBridge(wss, auth, sessions as never);
  server.on("upgrade", (req, socket, head) => {
    upgradeWebrtc(wss, req, socket, head);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing listen port");
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        wss.close();
        server.close(() => resolve());
      }),
  };
}

async function openViewer(port: number, audio = false) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/webrtc?sessionId=sess-1${audio ? "&channel=audio" : ""}`);
  socket.binaryType = "nodebuffer";
  const messages: Array<Buffer | string> = [];
  const frames: Array<{ kind: number; payload: Buffer }> = [];
  const assembler = new ChunkAssembler();
  socket.on("message", (data, isBinary) => {
    if (!isBinary) {
      messages.push(String(data));
      return;
    }
    const frame = assembler.push(Buffer.from(data as Buffer));
    if (frame) frames.push(frame);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  if (!audio) await waitFor(() => messages.some((item) => typeof item === "string" && item.includes('"hello"')));
  return { socket, messages, frames };
}

function waitClose(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for socket close")), 4000);
    socket.once("close", (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: String(reason) });
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}
