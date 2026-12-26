import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { ClientChannel } from "ssh2";
import { RTCPeerConnection, type RTCDataChannel } from "werift";
import type { AuthService } from "../auth.js";
import { openLoopbackForward } from "../ssh/client.js";
import { encodeJson, PacketReader, PacketType, WEBRTC_PORT, type StreamerMessage } from "./webrtc-protocol.js";
import type { WebrtcSessionManager } from "./webrtc.js";

export function createWebrtcWss(): WebSocketServer {
  return new WebSocketServer({ noServer: true });
}

export function attachWebrtcBridge(wss: WebSocketServer, auth: AuthService, sessions: WebrtcSessionManager): void {
  wss.on("connection", (socket, req) => {
    handleWebrtc(socket, req, auth, sessions).catch((err: unknown) => {
      console.warn(`[webrtc] bridge failed: ${err instanceof Error ? err.message : String(err)}`);
      socket.terminate();
    });
  });
}

export function upgradeWebrtc(wss: WebSocketServer, req: IncomingMessage, socket: Duplex, head: Buffer): void {
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
}

async function handleWebrtc(
  socket: WebSocket,
  req: IncomingMessage,
  auth: AuthService,
  sessions: WebrtcSessionManager,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const sessionId = url.searchParams.get("sessionId") ?? "";
  const token = readWsToken(req, url);
  if (!auth.isValid(token)) {
    socket.close(4401, "Authentication required");
    return;
  }
  const session = sessions.get(sessionId);
  if (!session) {
    socket.close(4404, "WebRTC session not found");
    return;
  }

  let stream: ClientChannel;
  try {
    stream = await openLoopbackForward(session.conn, WEBRTC_PORT);
  } catch (err) {
    socket.close(1011, truncateReason(err instanceof Error ? err.message : "Unable to open WebRTC tunnel"));
    await sessions.stop(session.id).catch(() => undefined);
    return;
  }

  sessions.markAttached(session.id);
  const pc = new RTCPeerConnection({ iceServers: [] });
  const channel = pc.createDataChannel("desktop");
  const reader = new PacketReader();
  let ready = false;

  const sendBrowser = (payload: unknown) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
  };

  pc.onicecandidate = (event) => {
    if (event.candidate) sendBrowser({ type: "ice", candidate: event.candidate });
  };

  const sendChannel = (data: string | Buffer) => {
    if (channel.readyState === "open") channel.send(data);
  };

  channel.onopen = () => {
    ready = true;
    sendChannel(JSON.stringify({ type: "ready", engine: "webrtc" }));
  };

  stream.on("data", (chunk: Buffer) => {
    try {
      for (const packet of reader.push(chunk)) {
        if (packet.kind === PacketType.json) {
          const msg = JSON.parse(packet.payload.toString("utf8")) as StreamerMessage;
          sendChannel(JSON.stringify(msg));
        } else if (packet.kind === PacketType.jpeg || packet.kind === PacketType.video) {
          sendChannel(packet.payload);
        } else if (packet.kind === PacketType.audio) {
          sendChannel(Buffer.concat([Buffer.from([packet.kind]), packet.payload]));
        }
      }
    } catch (err) {
      console.warn(`[webrtc] streamer packet error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  const writeStreamer = (message: StreamerMessage) => {
    if (stream.writable) stream.write(encodeJson(message));
  };

  channel.onmessage = (event) => {
    const data = event.data;
    if (typeof data !== "string") return;
    try {
      const msg = JSON.parse(data) as StreamerMessage;
      writeStreamer(msg);
    } catch {
      // Ignore malformed control messages.
    }
  };

  socket.on("message", (raw) => {
    void handleSignal(pc, raw, sendBrowser).catch((err: unknown) => {
      sendBrowser({ type: "error", error: err instanceof Error ? err.message : String(err) });
    });
  });

  const close = () => {
    try {
      channel.close();
    } catch {
      // ignore
    }
    void pc.close();
    if (typeof stream.close === "function") stream.close();
    else stream.destroy();
    void sessions.stop(session.id).catch(() => undefined);
  };
  socket.on("close", close);
  socket.on("error", close);
  stream.on("close", () => {
    if (socket.readyState === socket.OPEN) socket.close();
  });
  stream.on("error", close);

  sendBrowser({ type: "hello", sessionId, engine: "webrtc", micDefault: false });
  void ready;
}

async function handleSignal(
  pc: RTCPeerConnection,
  raw: RawData,
  sendBrowser: (payload: unknown) => void,
): Promise<void> {
  const text = rawToBuffer(raw).toString("utf8");
  const msg = JSON.parse(text) as { type?: string; sdp?: string; candidate?: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } };
  if (msg.type === "offer" && msg.sdp) {
    await pc.setRemoteDescription({ type: "offer", sdp: msg.sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    sendBrowser({ type: "answer", sdp: pc.localDescription?.sdp ?? answer.sdp });
    return;
  }
  if (msg.type === "ice" && msg.candidate) {
    await pc.addIceCandidate(msg.candidate);
  }
}

function truncateReason(reason: string): string {
  return Buffer.byteLength(reason) <= 120 ? reason : `${Buffer.from(reason).subarray(0, 100).toString()}…`;
}

function rawToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function readWsToken(req: IncomingMessage, url: URL): string | undefined {
  const queryToken = url.searchParams.get("token");
  if (queryToken) return queryToken;
  const cookie = req.headers.cookie ?? "";
  const match = cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("dhd_session="));
  return match ? decodeURIComponent(match.slice("dhd_session=".length)) : undefined;
}

export type { RTCDataChannel };
