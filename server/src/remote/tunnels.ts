import crypto from "node:crypto";
import net from "node:net";
import type { IncomingMessage } from "node:http";
import type { Client } from "ssh2";
import type { FriendHost } from "../types.js";
import { openForward, SshGateway, SshError } from "../ssh/client.js";
import { createTunnelHttpServer, isHttpTunnelPort } from "./proxy.js";

export interface TunnelRecord {
  id: string;
  hostId: string;
  hostName: string;
  targetIp: string;
  targetPort: number;
  localHost: string;
  localPort: number;
  url: string;
  proxyPath: string;
  previewUrl: string;
  httpPreview: boolean;
  createdAt: string;
  lastActivityAt: string;
  status: "active" | "closed";
}

export const MAX_TUNNEL_FORWARDS = 8;

export interface LiveTunnel extends TunnelRecord {
  server: net.Server;
  conn: Client;
  host: FriendHost;
  idleTimer: NodeJS.Timeout;
  activeForwards: number;
  reconnecting?: Promise<Client>;
  replacing?: boolean;
}

export function isPrivateOrLocalIp(ip: string): boolean {
  if (ip === "localhost") return true;
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts;
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

export function validateTunnelTarget(targetIp: string, targetPort: number): { targetIp: string; targetPort: number } {
  const ip = targetIp.trim();
  if (!isPrivateOrLocalIp(ip)) {
    throw Object.assign(new Error("targetIp must be a private or local IPv4 address"), { status: 400 });
  }
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw Object.assign(new Error("targetPort must be between 1 and 65535"), { status: 400 });
  }
  return { targetIp: ip === "localhost" ? "127.0.0.1" : ip, targetPort };
}

export class TunnelManager {
  private readonly tunnels = new Map<string, LiveTunnel>();

  constructor(
    private readonly ssh: SshGateway,
    private readonly bindHost: string,
    private readonly portStart: number,
    private readonly portEnd: number,
    private readonly idleMs: number,
    private readonly authorize?: (req: IncomingMessage) => boolean,
  ) {}

  list(): TunnelRecord[] {
    return [...this.tunnels.values()].map(publicTunnel);
  }

  get(id: string): TunnelRecord | undefined {
    const tunnel = this.tunnels.get(id);
    return tunnel ? publicTunnel(tunnel) : undefined;
  }

  getLive(id: string): LiveTunnel | undefined {
    return this.tunnels.get(id);
  }

  beginForward(id: string): boolean {
    const tunnel = this.tunnels.get(id);
    if (!tunnel || tunnel.activeForwards >= MAX_TUNNEL_FORWARDS) return false;
    tunnel.activeForwards += 1;
    return true;
  }

  endForward(id: string): void {
    const tunnel = this.tunnels.get(id);
    if (!tunnel) return;
    tunnel.activeForwards = Math.max(0, tunnel.activeForwards - 1);
  }

  touchById(id: string): void {
    const tunnel = this.tunnels.get(id);
    if (tunnel) this.touch(tunnel);
  }

  async open(host: FriendHost, targetIp: string, targetPort: number): Promise<TunnelRecord> {
    const target = validateTunnelTarget(targetIp, targetPort);
    const resolved = await this.ssh.connect(host);
    const id = crypto.randomUUID();
    const httpPreview = isHttpTunnelPort(target.targetPort);
    const server = httpPreview
      ? createTunnelHttpServer(this, id, this.authorize)
      : net.createServer((socket) => {
          const live = this.tunnels.get(id);
          if (!live) {
            socket.destroy();
            return;
          }
          this.touch(live);
          socket.on("error", () => socket.destroy());
          if (!this.beginForward(id)) {
            socket.destroy();
            return;
          }
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            this.endForward(id);
          };
          this.ensureConn(id).then((conn) => openForward(conn, target.targetIp, target.targetPort)).then(
            (stream) => {
              if (socket.destroyed) {
                stream.close();
                release();
                return;
              }
              socket.pipe(stream);
              stream.pipe(socket);
              const closeStream = () => {
                if (typeof stream.close === "function") stream.close();
                else stream.destroy();
              };
              const close = () => {
                socket.destroy();
                closeStream();
              };
              socket.on("error", close);
              stream.on("error", close);
              socket.on("close", () => {
                closeStream();
                release();
              });
              stream.on("close", () => socket.destroy());
            },
            (err: unknown) => {
              console.warn(`[tunnel] ${target.targetIp}:${target.targetPort} via ${host.name}: ${err instanceof Error ? err.message : String(err)}`);
              release();
              socket.destroy();
            },
          );
        });

    let localPort: number;
    try {
      localPort = await this.listenOnFreePort(server, httpPreview);
    } catch (err) {
      resolved.conn.end();
      throw err;
    }
    server.on("error", (err) => console.warn(`[tunnel] listener error: ${err.message}`));
    let connClosed = false;
    const watchClose = (conn: Client) => {
      conn.on("close", () => {
        const live = this.tunnels.get(id);
        if (!live || live.conn !== conn) {
          if (!this.tunnels.has(id)) connClosed = true;
          return;
        }
        if (live.replacing) return;
        void this.reconnect(id).catch((err: unknown) => {
          console.warn(`[tunnel] reconnect failed ${id}: ${err instanceof Error ? err.message : String(err)}`);
        });
      });
    };
    watchClose(resolved.conn);

    const now = new Date().toISOString();
    const displayHost = httpPreview ? "0.0.0.0" : this.bindHost === "0.0.0.0" ? "127.0.0.1" : this.bindHost;
    const scheme = "http";
    const live: LiveTunnel = {
      id,
      hostId: host.id,
      hostName: host.name,
      targetIp: target.targetIp,
      targetPort: target.targetPort,
      localHost: displayHost,
      localPort,
      url: `${scheme}://${displayHost === "0.0.0.0" ? "127.0.0.1" : displayHost}:${localPort}/`,
      proxyPath: `/api/tunnels/${id}/proxy/`,
      previewUrl: `${scheme}://127.0.0.1:${localPort}/`,
      httpPreview,
      createdAt: now,
      lastActivityAt: now,
      status: "active",
      server,
      conn: resolved.conn,
      host,
      idleTimer: setTimeout(() => void this.close(id), this.idleMs),
      activeForwards: 0,
    };
    live.idleTimer.unref?.();
    if (connClosed) {
      clearTimeout(live.idleTimer);
      resolved.conn.end();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        const closer = server as net.Server & { closeAllConnections?: () => void };
        closer.closeAllConnections?.();
      });
      throw new SshError("SSH connection closed before the tunnel was ready");
    }
    this.tunnels.set(id, live);
    return publicTunnel(live);
  }

  async ensureConn(id: string): Promise<Client> {
    const tunnel = this.tunnels.get(id);
    if (!tunnel) throw new SshError("Tunnel not found");
    if (tunnel.conn) return tunnel.conn;
    return this.reconnect(id);
  }

  async reconnect(id: string): Promise<Client> {
    const tunnel = this.tunnels.get(id);
    if (!tunnel) throw new SshError("Tunnel not found");
    if (tunnel.reconnecting) return tunnel.reconnecting;
    const work = (async () => {
      tunnel.replacing = true;
      try {
        tunnel.conn.end();
      } catch {
        // Previous connection is already gone.
      }
      const resolved = await this.ssh.connect(tunnel.host);
      if (!this.tunnels.has(id)) {
        resolved.conn.end();
        throw new SshError("Tunnel closed during reconnect");
      }
      tunnel.conn = resolved.conn;
      tunnel.replacing = false;
      resolved.conn.on("close", () => {
        const live = this.tunnels.get(id);
        if (!live || live.conn !== resolved.conn) return;
        if (live.replacing) return;
        void this.reconnect(id).catch((err: unknown) => {
          console.warn(`[tunnel] reconnect failed ${id}: ${err instanceof Error ? err.message : String(err)}`);
        });
      });
      return resolved.conn;
    })().finally(() => {
      const live = this.tunnels.get(id);
      if (live) {
        live.reconnecting = undefined;
        live.replacing = false;
      }
    });
    tunnel.reconnecting = work;
    return work;
  }

  async close(id: string): Promise<void> {
    const tunnel = this.tunnels.get(id);
    if (!tunnel) return;
    this.tunnels.delete(id);
    clearTimeout(tunnel.idleTimer);
    // End SSH first: open channels close, which destroys their sockets and
    // lets server.close() finish instead of waiting on live connections.
    tunnel.conn.end();
    await new Promise<void>((resolve) => {
      tunnel.server.close(() => resolve());
      const closer = tunnel.server as net.Server & { closeAllConnections?: () => void };
      closer.closeAllConnections?.();
    });
    tunnel.status = "closed";
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.tunnels.keys()]) {
      await this.close(id);
    }
  }

  private touch(tunnel: LiveTunnel): void {
    tunnel.lastActivityAt = new Date().toISOString();
    clearTimeout(tunnel.idleTimer);
    tunnel.idleTimer = setTimeout(() => void this.close(tunnel.id), this.idleMs);
    tunnel.idleTimer.unref?.();
  }

  private listenHost(httpPreview = false): string {
    if (httpPreview) return "0.0.0.0";
    return this.bindHost === "0.0.0.0" ? "0.0.0.0" : this.bindHost;
  }

  private async listenOnFreePort(server: net.Server, httpPreview = false): Promise<number> {
    const used = new Set([...this.tunnels.values()].map((tunnel) => tunnel.localPort));
    for (let port = this.portStart; port <= this.portEnd; port += 1) {
      if (used.has(port)) continue;
      const bound = await listenOnce(server, port, this.listenHost(httpPreview));
      if (bound) return port;
    }
    throw new SshError(`No free tunnel port in ${this.portStart}-${this.portEnd}`);
  }
}

function publicTunnel(tunnel: LiveTunnel | TunnelRecord): TunnelRecord {
  return {
    id: tunnel.id,
    hostId: tunnel.hostId,
    hostName: tunnel.hostName,
    targetIp: tunnel.targetIp,
    targetPort: tunnel.targetPort,
    localHost: tunnel.localHost,
    localPort: tunnel.localPort,
    url: tunnel.url,
    proxyPath: tunnel.proxyPath,
    previewUrl: tunnel.previewUrl,
    httpPreview: tunnel.httpPreview,
    createdAt: tunnel.createdAt,
    lastActivityAt: tunnel.lastActivityAt,
    status: tunnel.status,
  };
}

function listenOnce(server: net.Server, port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const onError = () => {
      server.off("error", onError);
      resolve(false);
    };
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve(true);
    });
  });
}

export const GATEWAY_SCRIPT = `
$route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object RouteMetric, InterfaceMetric | Select-Object -First 1
if ($route) { Write-Output $route.NextHop } else { Write-Output '' }
`.trim();
