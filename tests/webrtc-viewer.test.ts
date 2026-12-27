import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RTCPeerConnection } from "werift";
import { WebSocket } from "ws";
import request from "supertest";
import {
  ChunkAssembler,
  MediaKind,
  VIEWER_TIMEOUT_MS,
  WS_FALLBACK_MS,
  chunkMessage,
  offerHasApplicationChannel,
  remoteDesktopProgressDetail,
  shouldFallbackToWebSocket,
  viewerConnectTimedOut,
} from "../server/src/remote/webrtc-transport.js";
import { ChunkAssembler as ClientAssembler, chunkMessage as clientChunkMessage } from "../client/src/webrtcTransport.js";
import { encodeJson, encodePacket, PacketReader, PacketType } from "../server/src/remote/webrtc-protocol.js";
import { makeTempEnv, sampleHost } from "./helpers.js";

const fakeStream = new PassThrough();

vi.mock("../server/src/ssh/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/src/ssh/client.js")>();
  return {
    ...actual,
    openLoopbackForward: async () => fakeStream,
  };
});

const { attachWebrtcBridge, createWebrtcWss, upgradeWebrtc } = await import("../server/src/remote/webrtc-bridge.js");
const { AuthService } = await import("../server/src/auth.js");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("WebRTC viewer handshake", () => {
  it("includes m=application only after the desktop DataChannel is created", async () => {
    const empty = new RTCPeerConnection();
    const emptyOffer = await empty.createOffer();
    expect(offerHasApplicationChannel(emptyOffer.sdp)).toBe(false);
    await empty.close();

    const pc = new RTCPeerConnection();
    pc.createDataChannel("desktop");
    const offer = await pc.createOffer();
    expect(offerHasApplicationChannel(offer.sdp)).toBe(true);
    expect(offer.sdp).toContain("m=application");
    await pc.close();

    const source = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    const channelAt = source.indexOf('pc.createDataChannel("desktop")');
    const offerAt = source.indexOf("pc.createOffer()");
    expect(channelAt).toBeGreaterThan(-1);
    expect(offerAt).toBeGreaterThan(channelAt);
    expect(source).toContain('channel.binaryType = "arraybuffer"');
  });

  it("chunks and reassembles frames larger than Chrome's 256 KiB DataChannel limit", () => {
    const payload = Buffer.alloc(300 * 1024, 7);
    const chunks = chunkMessage(MediaKind.jpeg, payload, 42);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length < 256 * 1024)).toBe(true);
    const assembler = new ChunkAssembler();
    let frame = null;
    for (const chunk of chunks) frame = assembler.push(chunk);
    expect(frame?.kind).toBe(MediaKind.jpeg);
    expect(frame?.payload.equals(payload)).toBe(true);

    const clientChunks = clientChunkMessage(MediaKind.jpeg, payload, 7);
    const clientAssembler = new ClientAssembler();
    let clientFrame = null;
    for (const chunk of clientChunks) clientFrame = clientAssembler.push(chunk);
    expect(clientFrame?.payload.length).toBe(payload.length);
  });

  it("falls back to the WebSocket relay when ICE or the DataChannel does not open", async () => {
    expect(shouldFallbackToWebSocket({ dataChannelOpen: false, elapsedMs: WS_FALLBACK_MS - 1 })).toBe(false);
    expect(shouldFallbackToWebSocket({ dataChannelOpen: false, elapsedMs: WS_FALLBACK_MS })).toBe(true);
    expect(shouldFallbackToWebSocket({ dataChannelOpen: false, elapsedMs: 10, iceState: "failed" })).toBe(true);
    expect(shouldFallbackToWebSocket({ dataChannelOpen: true, elapsedMs: 20_000, iceState: "failed" })).toBe(false);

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

    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws/webrtc?sessionId=sess-1`);
    socket.binaryType = "nodebuffer";
    const messages: Array<Buffer | string> = [];
    socket.on("message", (data, isBinary) => {
      messages.push(isBinary ? Buffer.from(data as Buffer) : String(data));
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    await waitFor(() => messages.some((item) => typeof item === "string" && item.includes('"hello"')));

    socket.send(JSON.stringify({ type: "transport", mode: "ws" }));
    await waitFor(() => messages.some((item) => typeof item === "string" && item.includes('"mode":"ws"')));

    const jpeg = Buffer.alloc(300 * 1024, 9);
    fakeStream.write(encodePacket(PacketType.jpeg, jpeg));
    fakeStream.write(encodePacket(PacketType.audio, Buffer.from([0x7f, 0x7e, 0x7d])));
    fakeStream.write(encodeJson({ type: "mixer", master: 80 }));

    const assembler = new ChunkAssembler();
    const frames: Array<{ kind: number; payload: Buffer }> = [];
    await waitFor(() => {
      for (const item of messages) {
        if (!Buffer.isBuffer(item)) continue;
        const frame = assembler.push(item);
        if (frame) frames.push(frame);
      }
      return frames.some((frame) => frame.kind === MediaKind.jpeg) && frames.some((frame) => frame.kind === MediaKind.audio);
    });
    expect(frames.find((frame) => frame.kind === MediaKind.jpeg)?.payload.equals(jpeg)).toBe(true);
    expect(frames.find((frame) => frame.kind === MediaKind.audio)?.payload.equals(Buffer.from([0x7f, 0x7e, 0x7d]))).toBe(true);

    const received: Buffer[] = [];
    fakeStream.on("data", (chunk) => received.push(Buffer.from(chunk)));
    socket.send(JSON.stringify({ type: "mouse", x: 12, y: 34 }));
    await waitFor(() => received.length > 0);
    const reader = new PacketReader();
    const packets = reader.push(Buffer.concat(received));
    expect(packets[0]?.kind).toBe(PacketType.json);
    expect(JSON.parse(packets[0]!.payload.toString("utf8"))).toMatchObject({ type: "mouse", x: 12, y: 34 });

    socket.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("uses engine-aware Remote Desktop progress detail", async () => {
    expect(remoteDesktopProgressDetail("webrtc")).toContain("Connecting WebRTC viewer");
    expect(remoteDesktopProgressDetail("webrtc")).not.toContain("Connecting VNC viewer");
    expect(remoteDesktopProgressDetail("vnc")).toContain("Connecting VNC viewer");
    expect(remoteDesktopProgressDetail("vnc")).not.toContain("Connecting WebRTC viewer");

    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain("detail={remoteDesktopProgressDetail(engine)}");
    expect(page).not.toContain('detail="Checking VNC tools');
  });

  it("times out a stuck viewer without marking the host offline", async () => {
    expect(viewerConnectTimedOut({ live: false, elapsedMs: VIEWER_TIMEOUT_MS })).toBe(true);
    expect(viewerConnectTimedOut({ live: true, elapsedMs: VIEWER_TIMEOUT_MS + 5000 })).toBe(false);

    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    expect(session).toContain("WebRTC viewer timed out before video started");
    const bridge = await readFile(path.join(root, "server/src/remote/webrtc-bridge.ts"), "utf8");
    expect(bridge).toContain("dataChannelOpen = false");
    expect(bridge).toContain("bufferedAmount");
    expect(bridge).not.toContain("if (wsRelay) sendBrowser(msg)");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain("onError:");
    expect(page).toContain("failSession(message)");
    expect(page).toContain("Fall back to VNC");
    expect(page).toContain("The PC stays online if SSH is still reachable.");

    const { app, ctx } = await makeTempEnv();
    const created = await request(app).post("/api/hosts").send(sampleHost);
    const id = created.body.host.id as string;
    ctx.probes.noteReachable(id, 2);
    const started = await request(app).post(`/api/hosts/${id}/webrtc/start`).send({});
    expect(started.status).toBe(409);
    const hosts = await request(app).get("/api/hosts");
    expect(hosts.body.hosts[0].status.online).toBe(true);
  });
});

afterEach(() => {
  fakeStream.removeAllListeners("data");
});

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}
