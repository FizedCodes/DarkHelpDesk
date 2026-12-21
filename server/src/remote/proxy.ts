import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { ClientChannel } from "ssh2";
import { openForward } from "../ssh/client.js";
import type { LiveTunnel, TunnelManager } from "./tunnels.js";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
]);

export function isHttpTunnelPort(port: number): boolean {
  return port === 80 || port === 443 || port === 8080 || port === 8443;
}

export function stripFrameHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (lower === "x-frame-options") continue;
    if (lower === "content-security-policy") {
      const cleaned = stripFrameAncestors(Array.isArray(value) ? value.join("; ") : String(value));
      if (cleaned) out[key] = cleaned;
      continue;
    }
    out[key] = value;
  }
  return out;
}

export function stripFrameAncestors(csp: string): string {
  return csp
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !/^frame-ancestors\b/i.test(part))
    .join("; ");
}

export function createTunnelHttpServer(
  tunnels: TunnelManager,
  tunnelId: string,
  authorize?: (req: IncomingMessage) => boolean,
): http.Server {
  const server = http.createServer((req, res) => {
    if (authorize && !authorize(req)) {
      res.statusCode = 401;
      res.end("Authentication required");
      return;
    }
    void proxyRootHttp(tunnels, tunnelId, req, res).catch((err: unknown) => {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.end(err instanceof Error ? err.message : "Tunnel proxy failed");
      } else {
        res.end();
      }
    });
  });
  server.on("upgrade", (req, socket, head) => {
    if (authorize && !authorize(req)) {
      socket.destroy();
      return;
    }
    void proxyRootUpgrade(tunnels, tunnelId, req, socket, head).catch(() => socket.destroy());
  });
  return server;
}

export async function proxyRootHttp(
  tunnels: TunnelManager,
  tunnelId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const live = tunnels.getLive(tunnelId);
  if (!live) {
    res.statusCode = 404;
    res.end("Tunnel not found");
    return;
  }
  tunnels.touchById(tunnelId);
  if (!tunnels.beginForward(tunnelId)) {
    res.statusCode = 503;
    res.end("Too many tunnel connections");
    return;
  }
  const targetPath = req.url && req.url.startsWith("/") ? req.url : `/${req.url ?? ""}`;
  const useTls = live.targetPort === 443 || live.targetPort === 8443;
  let stream: ClientChannel | undefined;
  let tlsSocket: tls.TLSSocket | undefined;
  const cleanup = () => {
    tlsSocket?.destroy();
    if (stream) {
      if (typeof stream.close === "function") stream.close();
      else stream.destroy();
    }
    tunnels.endForward(tunnelId);
  };

  try {
    stream = await openForward(live.conn, live.targetIp, live.targetPort);
    const socket = useTls ? (tlsSocket = await wrapTls(stream, live.targetIp)) : stream;

    await new Promise<void>((resolve, reject) => {
      const headers = filterRequestHeaders(req.headers, live);
      const requestFn = useTls ? https.request : http.request;
      const upstream = requestFn(
        {
          host: live.targetIp,
          port: live.targetPort,
          path: targetPath,
          method: req.method,
          headers,
          agent: false,
          createConnection: () => socket as never,
          rejectUnauthorized: false,
          servername: live.targetIp,
        },
        (upstreamRes) => {
          const outHeaders = rewriteResponseHeaders(upstreamRes.headers, live);
          res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
          upstreamRes.pipe(res);
          upstreamRes.on("end", resolve);
          upstreamRes.on("error", reject);
        },
      );
      upstream.on("error", (err) => {
        if (!res.headersSent) {
          res.statusCode = 502;
          res.end(err.message);
        } else {
          res.end();
        }
        reject(err);
      });
      const abort = () => {
        if (res.writableEnded) return;
        upstream.destroy();
        resolve();
      };
      req.on("aborted", abort);
      res.on("close", abort);
      req.pipe(upstream);
    }).catch(() => undefined);
  } finally {
    cleanup();
  }
}

export async function proxyRootUpgrade(
  tunnels: TunnelManager,
  tunnelId: string,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<void> {
  const live = tunnels.getLive(tunnelId);
  if (!live) {
    socket.destroy();
    return;
  }
  tunnels.touchById(tunnelId);
  if (!tunnels.beginForward(tunnelId)) {
    socket.destroy();
    return;
  }
  let stream: ClientChannel | undefined;
  let upstream: ClientChannel | tls.TLSSocket | undefined;
  let released = false;
  const close = () => {
    if (released) return;
    released = true;
    socket.destroy();
    if (upstream) {
      if (typeof (upstream as ClientChannel).close === "function") (upstream as ClientChannel).close();
      else (upstream as Duplex).destroy();
    } else if (stream) {
      stream.close();
    }
    tunnels.endForward(tunnelId);
  };
  try {
    stream = await openForward(live.conn, live.targetIp, live.targetPort);
    const useTls = live.targetPort === 443 || live.targetPort === 8443;
    upstream = useTls ? await wrapTls(stream, live.targetIp) : stream;
    const targetPath = req.url && req.url.startsWith("/") ? req.url : `/${req.url ?? ""}`;
    const headerLines = [`${req.method ?? "GET"} ${targetPath} HTTP/1.1`];
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (key.toLowerCase() === "host") {
        headerLines.push(`Host: ${live.targetIp}:${live.targetPort}`);
        continue;
      }
      headerLines.push(`${key}: ${Array.isArray(value) ? value.join(", ") : value}`);
    }
    upstream.write(`${headerLines.join("\r\n")}\r\n\r\n`);
    if (head.length > 0) upstream.write(head);
    socket.pipe(upstream as NodeJS.WritableStream);
    (upstream as NodeJS.ReadableStream).pipe(socket);
    socket.on("error", close);
    upstream.on("error", close);
    socket.on("close", close);
  } catch (err) {
    close();
    throw err;
  }
}

function wrapTls(stream: ClientChannel, servername: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect({
      socket: stream as unknown as Duplex,
      rejectUnauthorized: false,
      servername,
    });
    tlsSocket.once("secureConnect", () => resolve(tlsSocket));
    tlsSocket.once("error", reject);
  });
}

function filterRequestHeaders(headers: IncomingMessage["headers"], live: LiveTunnel): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  out.host = `${live.targetIp}:${live.targetPort}`;
  return out;
}

function rewriteResponseHeaders(headers: IncomingMessage["headers"], live: LiveTunnel): http.OutgoingHttpHeaders {
  const out = stripFrameHeaders(headers);
  const location = headers.location;
  if (typeof location === "string") {
    out.location = rewriteRootLocation(location, live);
  }
  return out;
}

function rewriteRootLocation(location: string, live: LiveTunnel): string {
  try {
    if (location.startsWith("/")) return location;
    const parsed = new URL(location);
    if (parsed.hostname === live.targetIp || parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return location;
  } catch {
    return location;
  }
}

export function proxyPrefix(tunnelId: string): string {
  return `/api/tunnels/${tunnelId}/proxy`;
}

export function stripProxyPrefix(urlPath: string, tunnelId: string): string {
  const prefix = proxyPrefix(tunnelId);
  if (urlPath === prefix || urlPath === `${prefix}/`) return "/";
  if (urlPath.startsWith(`${prefix}/`)) return urlPath.slice(prefix.length) || "/";
  return urlPath.startsWith("/") ? urlPath : `/${urlPath}`;
}

export function rewriteLocation(location: string, tunnel: { id: string; targetIp: string; targetPort: number }): string {
  return rewriteRootLocation(location, tunnel as LiveTunnel);
}

export function rewriteSetCookie(cookie: string, _tunnelId: string): string {
  return cookie;
}

export function injectBaseHref(html: string, _tunnelId: string): string {
  return html;
}

export function rewriteHtmlUrls(html: string, _tunnelId: string): string {
  return html;
}

export async function proxyTunnelHttp(
  tunnels: TunnelManager,
  tunnelId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const original = req.url ?? "/";
  req.url = stripProxyPrefix(original, tunnelId);
  await proxyRootHttp(tunnels, tunnelId, req, res);
}

export async function proxyTunnelUpgrade(
  tunnels: TunnelManager,
  tunnelId: string,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<void> {
  req.url = stripProxyPrefix(req.url ?? "/", tunnelId);
  await proxyRootUpgrade(tunnels, tunnelId, req, socket, head);
}
