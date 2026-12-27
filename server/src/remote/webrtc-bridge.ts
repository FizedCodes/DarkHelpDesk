import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { ClientChannel } from "ssh2";
import { RTCPeerConnection, type RTCDataChannel } from "werift";
import type { AuthService } from "../auth.js";
import { openLoopbackForward } from "../ssh/client.js";
import { encodeJson, PacketReader, PacketType, WEBRTC_PORT, type StreamerMessage } from "./webrtc-protocol.js";
import {
  ChunkAssembler,
  MediaKind,
  WS_FALLBACK_MS,
  chunkMessage,
  shouldFallbackToWebSocket,
} from "./webrtc-transport.js";
import type { WebrtcSessionManager } from "./webrtc.js";

export function createWebrtcWss(): WebSocketServer {
  return new WebSocketServer({ noServer: true });
}

export const VIEWER_REPLACED_CODE = 4009;
export const VIEWER_REPLACED_REASON = "replaced by another viewer";
export const VIEWER_REPLACED_MESSAGE = "Taken over by another viewer";

const activeViewers = new Map<string, WebSocket>();

export function replaceActiveViewer(sessionId: string, socket: WebSocket): void {
  const previous = activeViewers.get(sessionId);
  activeViewers.set(sessionId, socket);
  if (!previous || previous === socket) return;
  if (previous.readyState === previous.OPEN) {
    previous.send(JSON.stringify({ type: "replaced", reason: VIEWER_REPLACED_MESSAGE }));
    previous.close(VIEWER_REPLACED_CODE, VIEWER_REPLACED_REASON);
  }
}

export function forgetActiveViewer(sessionId: string, socket: WebSocket): void {
  if (activeViewers.get(sessionId) === socket) activeViewers.delete(sessionId);
}

let nextBridgeId = 1;

function webrtcLog(message: string): void {
  console.warn(`[${new Date().toISOString()}] [webrtc] ${message}`);
}

export function attachWebrtcBridge(wss: WebSocketServer, auth: AuthService, sessions: WebrtcSessionManager): void {
  wss.on("connection", (socket, req) => {
    handleWebrtc(socket, req, auth, sessions).catch((err: unknown) => {
      webrtcLog(`bridge failed: ${err instanceof Error ? err.message : String(err)}`);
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
    const first = err instanceof Error ? err.message : String(err);
    webrtcLog(`tunnel open failed session=${sessionId}: ${first}`);
    const recovered = await sessions.recoverConnection(sessionId);
    if (!recovered) {
      socket.close(1011, truncateReason(first || "Unable to open WebRTC tunnel"));
      return;
    }
    try {
      stream = await openLoopbackForward(recovered.conn, WEBRTC_PORT);
    } catch (retryErr) {
      const reason = retryErr instanceof Error ? retryErr.message : String(retryErr);
      webrtcLog(`tunnel reopen failed session=${sessionId}: ${reason}`);
      socket.close(1011, truncateReason(reason || "Unable to open WebRTC tunnel"));
      return;
    }
  }

  sessions.markAttached(session.id);
  replaceActiveViewer(sessionId, socket);
  const bridgeId = nextBridgeId++;
  const pc = new RTCPeerConnection({ iceServers: [] });
  const reader = new PacketReader();
  const assembler = new ChunkAssembler();
  let channel: RTCDataChannel | null = null;
  let dataChannelOpen = false;
  let wsRelay = false;
  let replaced = false;
  let nextMessageId = 1;
  const startedAt = Date.now();
  const highWater = 1_000_000;
  const lowWater = 256_000;
  webrtcLog(`bridge open session=${sessionId} conn=${bridgeId}`);

  const bufferedAmount = () => {
    if (dataChannelOpen && channel) return channel.bufferedAmount ?? 0;
    if (wsRelay) return socket.bufferedAmount ?? 0;
    return 0;
  };

  const maybeResumeStream = () => {
    if (typeof stream.isPaused === "function" && stream.isPaused() && bufferedAmount() < lowWater) {
      stream.resume();
    }
  };

  const maybePauseStream = () => {
    if (bufferedAmount() > highWater && typeof stream.pause === "function" && !stream.isPaused()) {
      stream.pause();
    }
  };

  const sendBrowser = (payload: unknown) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
  };

  const enableWsRelay = () => {
    if (wsRelay) return;
    wsRelay = true;
    sendBrowser({ type: "transport", mode: "ws" });
  };

  const sendMedia = (kind: number, payload: Buffer) => {
    const congested = bufferedAmount() > highWater;
    if (congested) {
      if (kind === MediaKind.audio || kind === MediaKind.audioADPCM) return;
      if (kind === MediaKind.jpeg) return;
      if (kind === MediaKind.videoH264 && (payload[0] ?? 0) !== 1) return;
      if (kind === MediaKind.video && payload.byteLength > 0) return;
    }
    const chunks = chunkMessage(kind, payload, nextMessageId++);
    for (const chunk of chunks) {
      if (dataChannelOpen && channel?.readyState === "open") {
        channel.send(chunk);
      } else if (wsRelay && socket.readyState === socket.OPEN) {
        socket.send(chunk);
      }
    }
    maybePauseStream();
    maybeResumeStream();
  };

  const markChannelClosed = (reason: string) => {
    if (!dataChannelOpen && !channel) return;
    dataChannelOpen = false;
    webrtcLog(`datachannel closed session=${sessionId} conn=${bridgeId}: ${reason}`);
    enableWsRelay();
  };

  const bindChannel = (next: RTCDataChannel) => {
    channel = next;
    next.onopen = () => {
      dataChannelOpen = true;
      sendMedia(MediaKind.json, Buffer.from(JSON.stringify({ type: "ready", engine: "webrtc" }), "utf8"));
    };
    next.onclose = () => markChannelClosed("close");
    next.onerror = () => markChannelClosed("error");
    next.onmessage = (event) => {
      handleBrowserControl(event.data);
    };
  };

  const handleBrowserControl = (data: unknown) => {
    const text = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : "";
    if (!text) return;
    try {
      const msg = JSON.parse(text) as StreamerMessage & { mode?: string };
      if (msg.type === "transport" && msg.mode === "ws") {
        enableWsRelay();
        return;
      }
      if (msg.type === "offer" || msg.type === "ice" || msg.type === "answer") return;
      writeStreamer(msg);
    } catch {
      const assembled = Buffer.isBuffer(data) ? assembler.push(data) : null;
      if (assembled?.kind === MediaKind.json) {
        try {
          writeStreamer(JSON.parse(assembled.payload.toString("utf8")) as StreamerMessage);
        } catch {
          // Ignore malformed control messages.
        }
      }
    }
  };

  pc.ondatachannel = (event) => {
    bindChannel(event.channel);
  };

  pc.onicecandidate = (event) => {
    if (event.candidate) sendBrowser({ type: "ice", candidate: event.candidate });
  };
  pc.oniceconnectionstatechange = () => {
    if (shouldFallbackToWebSocket({ dataChannelOpen, elapsedMs: Date.now() - startedAt, iceState: pc.iceConnectionState })) {
      enableWsRelay();
    }
  };

  stream.on("data", (chunk: Buffer) => {
    try {
      if (!dataChannelOpen && !wsRelay && Date.now() - startedAt >= WS_FALLBACK_MS) enableWsRelay();
      for (const packet of reader.push(chunk)) {
        if (packet.kind === PacketType.json) {
          const msg = JSON.parse(packet.payload.toString("utf8")) as StreamerMessage;
          sendMedia(MediaKind.json, Buffer.from(JSON.stringify(msg), "utf8"));
          if (msg.type === "replaced") {
            replaced = true;
            sendBrowser({ type: "replaced", reason: msg.reason || VIEWER_REPLACED_MESSAGE });
            if (socket.readyState === socket.OPEN) socket.close(VIEWER_REPLACED_CODE, VIEWER_REPLACED_REASON);
          }
        } else if (packet.kind === PacketType.jpeg) {
          sendMedia(MediaKind.jpeg, packet.payload);
        } else if (packet.kind === PacketType.video) {
          sendMedia(MediaKind.videoH264, packet.payload);
        } else if (packet.kind === PacketType.audio) {
          sendMedia(MediaKind.audio, packet.payload);
        } else if (packet.kind === PacketType.audioADPCM) {
          sendMedia(MediaKind.audioADPCM, packet.payload);
        }
      }
    } catch (err) {
      webrtcLog(`streamer packet error session=${sessionId} conn=${bridgeId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  const writeStreamer = (message: StreamerMessage) => {
    if (stream.writable) stream.write(encodeJson(message));
  };

  socket.on("message", (raw) => {
    const buffer = rawToBuffer(raw);
    const text = buffer.toString("utf8");
    if (text.startsWith("{")) {
      try {
        const msg = JSON.parse(text) as { type?: string; mode?: string };
        if (msg.type === "transport" && msg.mode === "ws") {
          enableWsRelay();
          return;
        }
        if (msg.type === "offer" || msg.type === "ice" || msg.type === "answer") {
          void handleSignal(pc, raw, sendBrowser).catch((err: unknown) => {
            sendBrowser({ type: "error", error: err instanceof Error ? err.message : String(err) });
          });
          return;
        }
        handleBrowserControl(text);
        return;
      } catch (err) {
        sendBrowser({ type: "error", error: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
    handleBrowserControl(buffer);
  });

  const fallbackTimer = setTimeout(() => {
    if (shouldFallbackToWebSocket({ dataChannelOpen, elapsedMs: Date.now() - startedAt, iceState: pc.iceConnectionState })) {
      enableWsRelay();
    }
  }, WS_FALLBACK_MS);
  fallbackTimer.unref?.();

  const close = (reason: string) => {
    webrtcLog(`bridge close session=${sessionId} conn=${bridgeId}: ${reason}`);
    forgetActiveViewer(sessionId, socket);
    clearTimeout(fallbackTimer);
    dataChannelOpen = false;
    try {
      channel?.close();
    } catch {
      // ignore
    }
    void pc.close();
    if (typeof stream.close === "function") stream.close();
    else stream.destroy();
  };
  socket.on("close", () => close("viewer socket closed"));
  socket.on("error", (err: Error) => close(`viewer socket error: ${err.message}`));
  stream.on("close", () => {
    webrtcLog(`tunnel closed session=${sessionId} conn=${bridgeId}`);
    if (socket.readyState === socket.OPEN) {
      if (replaced) socket.close(VIEWER_REPLACED_CODE, VIEWER_REPLACED_REASON);
      else socket.close();
    }
  });
  stream.on("error", (err: Error) => close(`tunnel error: ${err.message}`));

  sendBrowser({ type: "hello", sessionId, engine: "webrtc", micDefault: false });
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
