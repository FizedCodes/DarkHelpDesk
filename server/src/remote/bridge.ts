import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { ClientChannel } from "ssh2";
import type { AuthService } from "../auth.js";
import { openLoopbackForward } from "../ssh/client.js";
import { VNC_PORT, type VncSessionManager } from "./vnc.js";
import { VIEWER_REPLACED_CODE, VIEWER_REPLACED_MESSAGE, VIEWER_REPLACED_REASON } from "./webrtc-backpressure.js";

export function createVncWss(): WebSocketServer {
  return new WebSocketServer({ noServer: true });
}

const activeVncViewers = new Map<string, WebSocket>();

export function attachVncBridge(wss: WebSocketServer, auth: AuthService, sessions: VncSessionManager): void {
  wss.on("connection", (socket, req) => {
    handleVnc(socket, req, auth, sessions).catch((err: unknown) => {
      console.warn(`[vnc] bridge failed: ${err instanceof Error ? err.message : String(err)}`);
      socket.terminate();
    });
  });
}

export function upgradeVnc(wss: WebSocketServer, req: IncomingMessage, socket: Duplex, head: Buffer): void {
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
}

async function handleVnc(
  socket: WebSocket,
  req: IncomingMessage,
  auth: AuthService,
  sessions: VncSessionManager,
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
    socket.close(4404, "VNC session not found");
    return;
  }

  const previous = activeVncViewers.get(sessionId);
  if (previous && previous !== socket && previous.readyState === previous.OPEN) {
    previous.send(JSON.stringify({ type: "replaced", reason: VIEWER_REPLACED_MESSAGE }));
    previous.close(VIEWER_REPLACED_CODE, VIEWER_REPLACED_REASON);
  }
  activeVncViewers.set(sessionId, socket);

  let stream: ClientChannel;
  try {
    stream = await openLoopbackForward(session.conn, VNC_PORT);
  } catch (err) {
    socket.close(1011, truncateReason(err instanceof Error ? err.message : "Unable to open VNC tunnel"));
    return;
  }
  if (socket.readyState !== socket.OPEN) {
    stream.close();
    return;
  }
  sessions.markAttached(session.id);
  socket.on("message", (data) => {
    if (stream.writable) stream.write(rawToBuffer(data));
  });
  const highWater = 1_000_000;
  const lowWater = 256_000;
  stream.on("data", (chunk: Buffer) => {
    if (socket.readyState !== socket.OPEN) return;
    socket.send(chunk, () => {
      if (stream.isPaused() && socket.bufferedAmount < lowWater) stream.resume();
    });
    if (socket.bufferedAmount > highWater) stream.pause();
  });
  const closeStream = () => {
    if (typeof stream.close === "function") stream.close();
    else stream.destroy();
  };
  const close = () => {
    closeStream();
    if (activeVncViewers.get(sessionId) === socket) activeVncViewers.delete(sessionId);
    if (socket.readyState === socket.OPEN) socket.close();
  };
  socket.on("close", () => {
    closeStream();
    if (activeVncViewers.get(sessionId) === socket) {
      activeVncViewers.delete(sessionId);
      void sessions.stop(session.id).catch(() => undefined);
    }
  });
  stream.on("close", close);
  socket.on("error", close);
  stream.on("error", close);
}

/** WebSocket close reasons are capped at 123 bytes; longer ones make `close` throw. */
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
