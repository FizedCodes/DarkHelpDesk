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
import {
  closeViewerSocket,
  decideAudioRoute,
  decideHiddenVideoDrop,
  decideVideoSend,
  enableTcpNoDelay,
  isAudioMediaKind,
  isVideoMediaKind,
  replaceViewerPair,
  type VideoBackpressureState,
} from "./webrtc-backpressure.js";
import type { WebrtcSessionManager } from "./webrtc.js";
import { readFeatureFlags } from "./feature-flags.js";

export const VIEWER_WS_PING_MS = 15_000;
export const VIEWER_WS_PONG_TIMEOUT_MS = 45_000;

export function protocolPingShouldClose(options: {
  hiddenTab: boolean;
  socketOpen: boolean;
  missedPong: boolean;
}): boolean {
  if (!options.socketOpen) return false;
  if (options.hiddenTab) return false;
  return options.missedPong;
}

export function attachProtocolPing(socket: WebSocket, onDead: () => void, hiddenTab = readFeatureFlags().hiddenTab): () => void {
  if (!hiddenTab) return () => undefined;
  let alive = true;
  const markAlive = () => {
    alive = true;
  };
  socket.on("pong", markAlive);
  const timer = setInterval(() => {
    if (socket.readyState !== socket.OPEN) return;
    if (!alive) {
      if (
        protocolPingShouldClose({
          hiddenTab,
          socketOpen: socket.readyState === socket.OPEN,
          missedPong: true,
        })
      ) {
        onDead();
        return;
      }
    }
    alive = false;
    try {
      socket.ping();
    } catch {
      onDead();
    }
  }, VIEWER_WS_PING_MS);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    socket.off("pong", markAlive);
  };
}

export function createWebrtcWss(): WebSocketServer {
  return new WebSocketServer({ noServer: true });
}

export const VIEWER_REPLACED_CODE = 4009;
export const VIEWER_REPLACED_REASON = "replaced by another viewer";
export const VIEWER_REPLACED_MESSAGE = "Another viewer took over this session";

const activeViewers = new Map<string, { videoWs: WebSocket; audioWs: WebSocket | null }>();
const streamerWriters = new Map<string, (message: StreamerMessage) => void>();

export function sendStreamerControl(sessionId: string, message: StreamerMessage): boolean {
  const write = streamerWriters.get(sessionId);
  if (!write) return false;
  write(message);
  return true;
}
const pendingAudio = new Map<string, WebSocket>();

export function replaceActiveViewer(sessionId: string, socket: WebSocket): void {
  const previous = activeViewers.get(sessionId);
  const next = replaceViewerPair(
    previous
      ? { videoWs: previous.videoWs, audioWs: previous.audioWs }
      : undefined,
    socket,
  );
  const pending = pendingAudio.get(sessionId) ?? null;
  if (pending && pending !== next.audioWs) {
    if (next.audioWs && next.audioWs !== pending) {
      closeViewerSocket(next.audioWs, 1000, "audio channel replaced");
    }
    next.audioWs = pending;
    pendingAudio.delete(sessionId);
  }
  activeViewers.set(sessionId, { videoWs: next.videoWs as WebSocket, audioWs: (next.audioWs as WebSocket | null) ?? null });
}

export function attachAudioViewer(sessionId: string, socket: WebSocket): void {
  const current = activeViewers.get(sessionId);
  if (!current) {
    const previous = pendingAudio.get(sessionId);
    if (previous && previous !== socket) closeViewerSocket(previous, 1000, "audio channel replaced");
    pendingAudio.set(sessionId, socket);
    return;
  }
  if (current.audioWs && current.audioWs !== socket) {
    closeViewerSocket(current.audioWs, 1000, "audio channel replaced");
  }
  current.audioWs = socket;
}

export function forgetAudioViewer(sessionId: string, socket: WebSocket): void {
  if (pendingAudio.get(sessionId) === socket) pendingAudio.delete(sessionId);
  const current = activeViewers.get(sessionId);
  if (current?.audioWs === socket) current.audioWs = null;
}

export function forgetActiveViewer(sessionId: string, socket: WebSocket): void {
  const current = activeViewers.get(sessionId);
  if (current?.videoWs !== socket) return;
  if (current.audioWs) closeViewerSocket(current.audioWs, 1000, "video channel closed");
  activeViewers.delete(sessionId);
}

function activeAudioSocket(sessionId: string): WebSocket | null {
  return activeViewers.get(sessionId)?.audioWs ?? null;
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
  enableTcpNoDelay(socket);
  wss.handleUpgrade(req, socket, head, (ws) => {
    enableTcpNoDelay(ws);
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

  enableTcpNoDelay(socket);
  enableTcpNoDelay(session.conn);
  enableTcpNoDelay((session.conn as { _sock?: unknown })._sock);

  const sessionFlags = session.flags ?? readFeatureFlags();

  if (url.searchParams.get("channel") === "audio") {
    attachAudioViewer(sessionId, socket);
    const stopPing = attachProtocolPing(socket, () => {
      try {
        socket.close();
      } catch {
        // ignore
      }
    }, sessionFlags.hiddenTab);
    socket.on("close", () => {
      stopPing();
      forgetAudioViewer(sessionId, socket);
    });
    socket.on("error", () => {
      stopPing();
      forgetAudioViewer(sessionId, socket);
    });
    return;
  }

  let stream: ClientChannel;
  let resumeTunnel: (() => Promise<boolean>) | null = null;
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
  // Ask the streamer for an IDR as soon as this viewer is attached.
  const bridgeId = nextBridgeId++;
  const pc = new RTCPeerConnection({ iceServers: [] });
  const reader = new PacketReader();
  const assembler = new ChunkAssembler();
  let channel: RTCDataChannel | null = null;
  let dataChannelOpen = false;
  let wsRelay = false;
  let replaced = false;
  let nextMessageId = 1;
  let audioDesktopPackets = 0;
  let audioMicPackets = 0;
  let audioDropped = 0;
  let audioLogAt = 0;
  const startedAt = Date.now();
  const highWater = 1_000_000;
  const lowWater = 256_000;
  let videoBackpressure: VideoBackpressureState = { awaitingKeyframeAfterDrop: false, lastKeyframeRequestAt: 0 };
  let viewerHidden = false;
  let lastKeyframeRequestAt = 0;
  let lastClientKeyframeLogAt = 0;
  let framesDc = 0;
  let bytesDc = 0;
  let framesWs = 0;
  let bytesWs = 0;
  let jsonWs = 0;
  let keyframeRequests = 0;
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

  const armChannelBackpressure = (next: RTCDataChannel) => {
    const channelWithThreshold = next as RTCDataChannel & {
      bufferedAmountLowThreshold?: number;
      onbufferedamountlow?: (() => void) | null;
    };
    channelWithThreshold.bufferedAmountLowThreshold = lowWater;
    channelWithThreshold.onbufferedamountlow = () => maybeResumeStream();
  };

  const sendBrowser = (payload: unknown) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
  };

  const notifyTransport = (mode: "webrtc" | "ws") => {
    sendBrowser({ type: "transport", mode });
  };

  const enableWsRelay = () => {
    if (wsRelay) return;
    wsRelay = true;
    notifyTransport("ws");
  };

  const writeStreamer = (message: StreamerMessage) => {
    if (stream.writable) stream.write(encodeJson(message));
  };
  streamerWriters.set(sessionId, writeStreamer);

  const requestStreamerKeyframe = (reason: string) => {
    const now = Date.now();
    if (now - lastKeyframeRequestAt < 750) return;
    lastKeyframeRequestAt = now;
    keyframeRequests += 1;
    webrtcLog(`keyframe request session=${sessionId} conn=${bridgeId} reason=${reason}`);
    writeStreamer({ type: "keyframe" });
  };

  const sendChunks = (target: WebSocket, kind: number, payload: Buffer) => {
    const chunks = chunkMessage(kind, payload, nextMessageId++);
    for (const chunk of chunks) {
      if (target.readyState === target.OPEN) target.send(chunk);
    }
  };

  const sendMedia = (kind: number, payload: Buffer) => {
    const hiddenTab = sessionFlags.hiddenTab;
    if (decideHiddenVideoDrop({ hiddenTab, viewerHidden, kindIsVideo: isVideoMediaKind(kind) })) {
      videoBackpressure = { ...videoBackpressure, awaitingKeyframeAfterDrop: true };
      return;
    }
    if (isAudioMediaKind(kind)) {
      if (kind === MediaKind.micAudio || kind === MediaKind.micADPCM) audioMicPackets += 1;
      else audioDesktopPackets += 1;
      const nowAudio = Date.now();
      if (nowAudio - audioLogAt >= 2000) {
        audioLogAt = nowAudio;
        webrtcLog(`[audio] session=${sessionId} desktop=${audioDesktopPackets} mic=${audioMicPackets} dropped=${audioDropped}`);
      }
      const audioWs = activeAudioSocket(sessionId);
      const route = decideAudioRoute({
        audioWsOpen: Boolean(audioWs && audioWs.readyState === audioWs.OPEN),
        audioBufferedAmount: audioWs?.bufferedAmount ?? 0,
        viewerHidden,
        hiddenTab,
      });
      if (route.drop) {
        audioDropped += 1;
        return;
      }
      if (route.target === "audio" && audioWs) {
        sendChunks(audioWs, kind, payload);
        return;
      }
    }

    if (hiddenTab && isVideoMediaKind(kind)) {
      const amount = wsRelay && !(dataChannelOpen && channel?.readyState === "open")
        ? socket.bufferedAmount ?? 0
        : bufferedAmount();
      const decision = decideVideoSend({
        kind,
        payload,
        bufferedAmount: amount,
        state: videoBackpressure,
        now: Date.now(),
      });
      videoBackpressure = decision.state;
      if (decision.requestKeyframe) requestStreamerKeyframe("hidden-tab-backpressure");
      if (decision.drop) return;
    } else if (wsRelay && isVideoMediaKind(kind) && !(dataChannelOpen && channel?.readyState === "open")) {
      const decision = decideVideoSend({
        kind,
        payload,
        bufferedAmount: socket.bufferedAmount ?? 0,
        state: videoBackpressure,
        now: Date.now(),
      });
      videoBackpressure = decision.state;
      if (decision.requestKeyframe) requestStreamerKeyframe("ws-backpressure");
      if (decision.drop) return;
    } else {
      const congested = bufferedAmount() > highWater;
      if (congested && isVideoMediaKind(kind)) {
        const decision = decideVideoSend({
          kind,
          payload,
          bufferedAmount: bufferedAmount(),
          state: videoBackpressure,
          now: Date.now(),
        });
        videoBackpressure = decision.state;
        if (decision.requestKeyframe) requestStreamerKeyframe("dc-backpressure");
        if (decision.drop) return;
      }
    }
    if (kind === MediaKind.json) {
      if (dataChannelOpen && channel?.readyState === "open") {
        const chunks = chunkMessage(kind, payload, nextMessageId++);
        for (const chunk of chunks) channel.send(chunk);
      } else if (socket.readyState === socket.OPEN) {
        jsonWs += 1;
        socket.send(payload.toString("utf8"));
      }
      return;
    }
    if (!(dataChannelOpen && channel?.readyState === "open")) {
      enableWsRelay();
    }
    const chunks = chunkMessage(kind, payload, nextMessageId++);
    for (const chunk of chunks) {
      if (dataChannelOpen && channel?.readyState === "open") {
        channel.send(chunk);
        framesDc += 1;
        bytesDc += chunk.byteLength;
      } else if (socket.readyState === socket.OPEN) {
        socket.send(chunk, () => maybeResumeStream());
        framesWs += 1;
        bytesWs += chunk.byteLength;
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
    armChannelBackpressure(next);
    next.onopen = () => {
      dataChannelOpen = true;
      wsRelay = false;
      notifyTransport("webrtc");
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
      const msg = JSON.parse(text) as StreamerMessage & { mode?: string; hidden?: boolean };
      if (msg.type === "transport" && msg.mode === "ws") {
        enableWsRelay();
        return;
      }
      if (msg.type === "offer" || msg.type === "ice" || msg.type === "answer") return;
      if (msg.type === "viewer-state") {
        if (!sessionFlags.hiddenTab) return;
        const nextHidden = Boolean(msg.hidden);
        const becameVisible = viewerHidden && !nextHidden;
        viewerHidden = nextHidden;
        writeStreamer(msg);
        if (becameVisible) requestStreamerKeyframe("viewer-visible");
        return;
      }
      if (msg.type === "viewer-stats" && typeof (msg as { audioDiag?: string }).audioDiag === "string" && (msg as { audioDiag?: string }).audioDiag) {
        webrtcLog(`[audio] session=${sessionId} ${(msg as { audioDiag?: string }).audioDiag}`);
      }
      if (msg.type === "keyframe") {
        const now = Date.now();
        if (now - lastClientKeyframeLogAt >= 1000) {
          lastClientKeyframeLogAt = now;
          const reason = msg.reason || "client";
          const monitor = msg.monitorIndex == null ? "all" : String(msg.monitorIndex);
          webrtcLog(`client keyframe session=${sessionId} conn=${bridgeId} monitor=${monitor} reason=${reason}`);
        }
      }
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

  const onTunnelData = (chunk: Buffer) => {
    try {
      if (!dataChannelOpen && !wsRelay && Date.now() - startedAt >= WS_FALLBACK_MS) enableWsRelay();
      for (const packet of reader.push(chunk)) {
        if (packet.kind === PacketType.json) {
          const msg = JSON.parse(packet.payload.toString("utf8")) as StreamerMessage;
          sendMedia(MediaKind.json, Buffer.from(JSON.stringify(msg), "utf8"));
          if (msg.type === "replaced") {
            replaced = true;
            sendBrowser({ type: "replaced", reason: msg.reason || VIEWER_REPLACED_MESSAGE });
            const audioWs = activeAudioSocket(sessionId);
            closeViewerSocket(audioWs, VIEWER_REPLACED_CODE, VIEWER_REPLACED_REASON, true);
            if (socket.readyState === socket.OPEN) socket.close(VIEWER_REPLACED_CODE, VIEWER_REPLACED_REASON);
          }
        } else if (packet.kind === PacketType.jpeg) {
          sendMedia(MediaKind.jpeg, packet.payload);
        } else if (packet.kind === PacketType.video) {
          sendMedia(MediaKind.videoH264, packet.payload);
        } else if (packet.kind === PacketType.jpegMonitor) {
          sendMedia(MediaKind.jpegMonitor, packet.payload);
        } else if (packet.kind === PacketType.videoMonitor) {
          sendMedia(MediaKind.videoH264Monitor, packet.payload);
        } else if (packet.kind === PacketType.audio) {
          sendMedia(MediaKind.audio, packet.payload);
        } else if (packet.kind === PacketType.audioADPCM) {
          sendMedia(MediaKind.audioADPCM, packet.payload);
        } else if (packet.kind === PacketType.micAudio) {
          sendMedia(MediaKind.micAudio, packet.payload);
        } else if (packet.kind === PacketType.micADPCM) {
          sendMedia(MediaKind.micADPCM, packet.payload);
        }
      }
    } catch (err) {
      webrtcLog(`streamer packet error session=${sessionId} conn=${bridgeId}: ${err instanceof Error ? err.message : String(err)}`);
    }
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

  const keepaliveTimer = setInterval(() => {
    writeStreamer({ type: "ping" });
  }, 10_000);
  keepaliveTimer.unref?.();
  const stopViewerPing = attachProtocolPing(socket, () => close("viewer websocket ping timeout"), sessionFlags.hiddenTab);

  let closed = false;
  const close = (reason: string) => {
    if (closed) return;
    closed = true;
    webrtcLog(
      `bridge close session=${sessionId} conn=${bridgeId}: ${reason} framesDc=${framesDc} bytesDc=${bytesDc} framesWs=${framesWs} bytesWs=${bytesWs} jsonWs=${jsonWs} keyframes=${keyframeRequests}`,
    );
    forgetActiveViewer(sessionId, socket);
    sessions.markDetached?.(sessionId);
    clearTimeout(fallbackTimer);
    clearInterval(keepaliveTimer);
    stopViewerPing();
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
  socket.on("close", () => {
    streamerWriters.delete(sessionId);
    close("viewer socket closed");
  });
  socket.on("error", (err: Error) => close(`viewer socket error: ${err.message}`));
  const bindTunnel = (next: ClientChannel) => {
    next.on("data", onTunnelData);
    next.on("close", () => {
      webrtcLog(`tunnel closed session=${sessionId} conn=${bridgeId}`);
      if (closed || replaced || socket.readyState !== socket.OPEN) return;
      void (resumeTunnel?.() ?? Promise.resolve(false)).then((ok) => {
        if (ok || closed) return;
        if (socket.readyState === socket.OPEN) socket.close();
      });
    });
    next.on("error", (err: Error) => close(`tunnel error: ${err.message}`));
  };
  resumeTunnel = async () => {
    const recovered = await sessions.recoverConnection(sessionId);
    if (!recovered || closed) return false;
    try {
      const next = await openLoopbackForward(recovered.conn, WEBRTC_PORT);
      stream = next;
      bindTunnel(next);
      webrtcLog(`tunnel resumed session=${sessionId} conn=${bridgeId}`);
      return true;
    } catch (err) {
      webrtcLog(`tunnel resume failed session=${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  };
  bindTunnel(stream);

  requestStreamerKeyframe("viewer-attach");
  sendBrowser({ type: "hello", sessionId, engine: "webrtc", micDefault: true, featureFlags: sessionFlags });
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
