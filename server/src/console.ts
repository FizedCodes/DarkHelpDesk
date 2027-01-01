import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { AuthService } from "./auth.js";
import { HostStore } from "./hosts/store.js";
import { stripAnsi } from "./logs/format.js";
import { formatLiveLine } from "./logs/format.js";
import { LiveLog } from "./logs/live.js";
import { openShell, type SshGateway } from "./ssh/client.js";

interface ConsoleMessage {
  type: string;
  data?: string;
  cols?: number;
  rows?: number;
  enabled?: boolean;
}

export function attachConsoleServer(
  wss: WebSocketServer,
  hosts: HostStore,
  auth: AuthService,
  liveLog: LiveLog,
  ssh: SshGateway,
): void {
  wss.on("connection", (socket, req) => {
    handleConsole(socket, req, hosts, auth, liveLog, ssh).catch((err: unknown) => {
      console.warn(`[console] session failed: ${err instanceof Error ? err.message : String(err)}`);
      socket.close();
    });
  });
}

async function handleConsole(
  socket: WebSocket,
  req: IncomingMessage,
  hosts: HostStore,
  auth: AuthService,
  liveLog: LiveLog,
  ssh: SshGateway,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const hostId = url.searchParams.get("hostId") ?? "";
  const token = readWsToken(req, url);

  if (!auth.isValid(token)) {
    socket.close(4401, "Authentication required");
    return;
  }

  const host = await hosts.get(hostId);
  if (!host) {
    send(socket, { type: "error", message: "Host not found" });
    socket.close();
    return;
  }

  let mirror = url.searchParams.get("mirror") === "1";
  let closed = false;
  const connCleanup: Array<() => void> = [];

  const closeAll = () => {
    if (closed) return;
    closed = true;
    for (const fn of connCleanup) fn();
  };

  socket.on("close", closeAll);
  socket.on("error", closeAll);

  try {
    send(socket, { type: "status", message: `Connecting to ${host.name}` });
    send(socket, { type: "progress", stage: 1, total: 4, id: "socks", label: "Opening SOCKS5 tunnel", percent: 10 });
    const plan = ssh.plan(host);
    const planned = plan.attempts[0];
    if (planned) {
      send(socket, {
        type: "route",
        route: planned.id,
        label: ssh.pathLabel(),
        endpoint: `${planned.endpoint.host}:${planned.endpoint.port}`,
      });
    }
    const resolved = await ssh.connect(host, (progress) => {
      send(socket, { type: "progress", ...progress, percent: progress.stage * 22 });
      send(socket, { type: "status", message: `Stage ${progress.stage}/${progress.total}: ${progress.label}` });
    });
    connCleanup.push(() => resolved.conn.end());
    if (closed) {
      resolved.conn.end();
      return;
    }
    resolved.conn.on("close", () => {
      if (closed) return;
      void resumeConsole();
    });
    send(socket, { type: "progress", stage: 4, total: 4, id: "shell", label: "Waiting for channel", percent: 88 });
    send(socket, { type: "status", message: "Stage 4/4: Waiting for channel" });
    let stream = await openShell(resolved.conn, 120, 32);
    connCleanup.push(() => stream.close());
    if (closed) {
      closeAll();
      return;
    }
    let resuming = false;
    const resumeConsole = async () => {
      if (closed || resuming) return;
      resuming = true;
      send(socket, { type: "status", message: "SSH connection lost; reconnecting" });
      try {
        const next = await ssh.connect(host);
        if (closed) {
          next.conn.end();
          return;
        }
        connCleanup.push(() => next.conn.end());
        stream = await openShell(next.conn, 120, 32);
        connCleanup.push(() => stream.close());
        bindShell(stream);
        next.conn.on("close", () => {
          void resumeConsole();
        });
        send(socket, { type: "status", message: `SSH session resumed via ${next.endpointHost}:${next.endpointPort}` });
        console.warn(`[${new Date().toISOString()}] [failover] console ${host.name} resumed on ${next.endpointHost}:${next.endpointPort}`);
      } catch (err) {
        send(socket, { type: "error", message: err instanceof Error ? err.message : String(err) });
        socket.close();
      } finally {
        resuming = false;
      }
    };
    const bindShell = (shell: typeof stream) => {
      shell.on("error", (err: Error) => {
        if (closed || shell !== stream) return;
        send(socket, { type: "status", message: `Remote shell error: ${err.message}` });
        void resumeConsole();
      });
      shell.on("data", (chunk: Buffer) => {
        const data = sendData(chunk);
        if (mirror) {
          const plain = stripAnsi(data).replace(/\r/g, "");
          for (const line of plain.split("\n")) {
            if (line.trim().length === 0) continue;
            void liveLog.append(formatLiveLine(host, line));
          }
        }
      });
      shell.stderr.on("data", (chunk: Buffer) => {
        sendData(chunk);
      });
      shell.on("close", () => {
        if (closed || shell !== stream) return;
        void resumeConsole();
      });
    };

    send(socket, {
      type: "route",
      route: resolved.route,
      label: ssh.pathLabel(),
      endpoint: `${resolved.endpointHost}:${resolved.endpointPort}`,
    });
    send(socket, { type: "progress", stage: 4, total: 4, id: "shell", label: "Shell ready", percent: 100 });
    send(socket, { type: "status", message: `SSH session ready via ${ssh.pathLabel()}` });

    const highWater = 1_000_000;
    const lowWater = 256_000;
    const sendData = (chunk: Buffer) => {
      const data = chunk.toString("utf8");
      send(socket, { type: "data", data }, () => {
        if (stream.isPaused() && socket.bufferedAmount < lowWater) stream.resume();
      });
      if (socket.bufferedAmount > highWater) stream.pause();
      return data;
    };
    bindShell(stream);

    socket.on("message", (raw) => {
      let msg: ConsoleMessage;
      try {
        msg = JSON.parse(String(raw)) as ConsoleMessage;
      } catch {
        return;
      }
      if (closed) return;
      if (msg.type === "data" && typeof msg.data === "string") {
        if (stream.writable) stream.write(msg.data);
      } else if (msg.type === "resize") {
        const cols = Number(msg.cols) || 80;
        const rows = Number(msg.rows) || 24;
        try {
          stream.setWindow(rows, cols, 0, 0);
        } catch {
          // Channel already gone; its 'close' handler ends the session.
        }
      } else if (msg.type === "mirror") {
        mirror = Boolean(msg.enabled);
        send(socket, { type: "status", message: mirror ? "Mirroring session to live-session.log" : "Live log mirror off" });
      } else if (msg.type === "disconnect") {
        socket.close();
      }
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    send(socket, { type: "error", message });
    socket.close();
    closeAll();
  }
}

function send(socket: WebSocket, payload: Record<string, unknown>, done?: () => void): void {
  if (socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify(payload), done);
    return;
  }
  done?.();
}

function readWsToken(req: IncomingMessage, url: URL): string | undefined {
  const queryToken = url.searchParams.get("token");
  if (queryToken) return queryToken;
  const cookie = req.headers.cookie ?? "";
  const match = cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith("dhd_session="));
  return match ? decodeURIComponent(match.slice("dhd_session=".length)) : undefined;
}

export function createConsoleWss(): WebSocketServer {
  return new WebSocketServer({ noServer: true });
}

export function upgradeConsole(
  wss: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): void {
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
}
