import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { AuthService } from "../auth.js";
import { VNC_PORT, type VncSessionManager } from "./vnc.js";

export function createVncWss(): WebSocketServer {
  return new WebSocketServer({ noServer: true });
}

export function attachVncBridge(wss: WebSocketServer, auth: AuthService, sessions: VncSessionManager): void {
  wss.on("connection", (socket, req) => {
    void handleVnc(socket, req, auth, sessions);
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

  session.conn.forwardOut("127.0.0.1", 0, "127.0.0.1", VNC_PORT, (err, stream) => {
    if (err || !stream) {
      socket.close(1011, err?.message ?? "Unable to open VNC tunnel");
      void sessions.stop(session.id);
      return;
    }
    sessions.markAttached(session.id);
    socket.on("message", (data) => {
      stream.write(rawToBuffer(data));
    });
    stream.on("data", (chunk: Buffer) => {
      if (socket.readyState === socket.OPEN) socket.send(chunk);
    });
    const closeStream = () => {
      if (typeof stream.close === "function") stream.close();
      else stream.destroy();
    };
    const close = () => {
      closeStream();
      if (socket.readyState === socket.OPEN) socket.close();
    };
    socket.on("close", () => {
      closeStream();
      void sessions.stop(session.id);
    });
    stream.on("close", close);
    socket.on("error", close);
    stream.on("error", close);
  });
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
