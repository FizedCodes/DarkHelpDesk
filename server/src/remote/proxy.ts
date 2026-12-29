import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { ClientChannel } from "ssh2";
import { openForward, SshError } from "../ssh/client.js";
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
    if (lower === "content-security-policy" || lower === "content-security-policy-report-only") {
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

export function tlsServerName(targetHost: string): string | undefined {
  const host = targetHost.trim();
  if (!host || net.isIP(host)) return undefined;
  return host;
}

export async function proxyRootHttp(
  tunnels: TunnelManager,
  tunnelId: string,
  req: IncomingMessage,
  res: ServerResponse,
  mode: "root" | "preview" = "root",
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
    const openOnce = async () => {
      const conn = await withTimeout(tunnels.ensureConn(tunnelId), 20_000, "Timed out waiting for the tunnel SSH connection");
      return withTimeout(openForward(conn, live.targetIp, live.targetPort), 20_000, "Timed out waiting for a tunnel channel");
    };
    try {
      stream = await openOnce();
    } catch (first) {
      const message = first instanceof Error ? first.message : String(first);
      if (!/Not connected|ECONNRESET|connection closed/i.test(message)) throw first;
      await tunnels.reconnect(tunnelId);
      stream = await openOnce();
    }
    const socket = useTls ? (tlsSocket = await wrapTls(stream, live.targetIp)) : stream;

    await new Promise<void>((resolve, reject) => {
      const headers = filterRequestHeaders(req.headers, live, mode === "preview");
      // Node 22 ignores options.createConnection when agent is false and dials
      // host:port from this NIC. Pin a one-shot Agent to the SSH forwardOut
      // socket (already TLS-wrapped for :443/:8443) so HTTP is written there.
      const agent = new http.Agent({ keepAlive: false });
      agent.createConnection = () => socket as unknown as net.Socket;
      let reqTimer: NodeJS.Timeout | undefined;
      const clearReqTimer = () => {
        if (reqTimer) {
          clearTimeout(reqTimer);
          reqTimer = undefined;
        }
      };
      const upstream = http.request(
        {
          host: live.targetIp,
          port: live.targetPort,
          path: targetPath,
          method: req.method,
          headers,
          agent,
        },
        (upstreamRes) => {
          clearReqTimer();
          const outHeaders = rewriteResponseHeaders(upstreamRes.headers, live, mode);
          const contentType = String(upstreamRes.headers["content-type"] ?? "");
          if (mode === "preview" && /text\/html/i.test(contentType)) {
            const chunks: Buffer[] = [];
            upstreamRes.on("data", (chunk: Buffer) => chunks.push(chunk));
            upstreamRes.on("end", () => {
              const html = injectBaseHref(rewriteHtmlUrls(Buffer.concat(chunks).toString("utf8"), live.id), live.id);
              delete outHeaders["content-length"];
              delete outHeaders["content-encoding"];
              res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
              res.end(html);
              resolve();
            });
            upstreamRes.on("error", reject);
            return;
          }
          res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
          upstreamRes.pipe(res);
          upstreamRes.on("end", resolve);
          upstreamRes.on("error", reject);
        },
      );
      // ssh2 ClientChannel is a Duplex without socket.setTimeout(). Node's
      // ClientRequest.setTimeout() forwards to that method and crashes preview.
      reqTimer = setTimeout(() => {
        upstream.destroy(new Error("Upstream tunnel request timed out"));
      }, 30_000);
      reqTimer.unref?.();
      upstream.on("error", (err) => {
        clearReqTimer();
        if (!res.headersSent) {
          res.statusCode = 502;
          res.end(err.message);
        } else {
          res.end();
        }
        reject(err);
      });
      upstream.on("close", () => {
        clearReqTimer();
      });
      const abort = () => {
        if (res.writableEnded) return;
        clearReqTimer();
        upstream.destroy();
        resolve();
      };
      req.on("aborted", abort);
      res.on("close", abort);
      req.pipe(upstream);
    }).catch(() => undefined);
  } catch (err) {
    if (!res.headersSent) {
      res.statusCode = 502;
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(tunnelErrorPage(err instanceof Error ? err.message : "Tunnel forward failed"));
    }
  } finally {
    cleanup();
  }
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new SshError(message)), timeoutMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function tunnelErrorPage(message: string): string {
  const safe = message.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Tunnel unavailable</title></head><body style="font-family:sans-serif;background:#111;color:#eee;padding:24px"><h1>Tunnel preview unavailable</h1><p>${safe}</p><p>The SSH forward could not be opened. Retry in a moment; the host connection will be restored automatically.</p></body></html>`;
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
    const conn = await tunnels.ensureConn(tunnelId);
    stream = await openForward(conn, live.targetIp, live.targetPort);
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
    upstream.on("close", close);
  } catch (err) {
    close();
    throw err;
  }
}

function wrapTls(stream: ClientChannel, targetHost: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const servername = tlsServerName(targetHost);
    const tlsSocket = tls.connect({
      socket: stream as unknown as Duplex,
      rejectUnauthorized: false,
      ...(servername ? { servername } : {}),
    });
    tlsSocket.once("secureConnect", () => resolve(tlsSocket));
    tlsSocket.once("error", reject);
  });
}

function filterRequestHeaders(
  headers: IncomingMessage["headers"],
  live: LiveTunnel,
  dropEncoding = false,
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (dropEncoding && lower === "accept-encoding") continue;
    out[key] = value;
  }
  out.host = `${live.targetIp}:${live.targetPort}`;
  return out;
}

function rewriteResponseHeaders(
  headers: IncomingMessage["headers"],
  live: LiveTunnel,
  mode: "root" | "preview" = "root",
): http.OutgoingHttpHeaders {
  const out = stripFrameHeaders(headers);
  const location = headers.location;
  if (typeof location === "string") {
    out.location = mode === "preview" ? rewriteLocation(location, live) : rewriteRootLocation(location, live);
  }
  if (mode === "preview") {
    const cookies = headers["set-cookie"];
    if (cookies) {
      const list = Array.isArray(cookies) ? cookies : [cookies];
      out["set-cookie"] = list.map((cookie) => rewriteSetCookie(cookie, live.id));
    }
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

export function previewPrefix(tunnelId: string): string {
  return `/api/tunnels/${tunnelId}/preview`;
}

export function stripProxyPrefix(urlPath: string, tunnelId: string): string {
  return stripMountedPrefix(urlPath, proxyPrefix(tunnelId));
}

export function stripPreviewPrefix(urlPath: string, tunnelId: string): string {
  return stripMountedPrefix(urlPath, previewPrefix(tunnelId));
}

function stripMountedPrefix(urlPath: string, prefix: string): string {
  const qIndex = urlPath.indexOf("?");
  const path = qIndex === -1 ? urlPath : urlPath.slice(0, qIndex);
  const query = qIndex === -1 ? "" : urlPath.slice(qIndex);
  if (path === prefix || path === `${prefix}/`) return `/${query}`;
  if (path.startsWith(`${prefix}/`)) return `${path.slice(prefix.length) || "/"}${query}`;
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `${normalized}${query}`;
}

export function rewriteLocation(location: string, tunnel: { id: string; targetIp: string; targetPort: number }): string {
  const prefix = previewPrefix(tunnel.id);
  const join = (pathname: string, search = "", hash = "") => {
    const path = pathname.startsWith("/") ? pathname : `/${pathname}`;
    return `${prefix}${path}${search}${hash}`;
  };
  if (location.startsWith("/") && !location.startsWith("//")) return join(location);
  try {
    const parsed = new URL(location, `http://${tunnel.targetIp}:${tunnel.targetPort}`);
    if (
      parsed.hostname === tunnel.targetIp ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1"
    ) {
      return join(parsed.pathname || "/", parsed.search, parsed.hash);
    }
    return location;
  } catch {
    return location;
  }
}

export function rewriteSetCookie(cookie: string, tunnelId: string): string {
  const prefix = previewPrefix(tunnelId);
  const parts = cookie
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  const [nameValue, ...attrs] = parts;
  if (!nameValue) return cookie;
  const kept = [nameValue];
  let pathSet = false;
  for (const attr of attrs) {
    const eq = attr.indexOf("=");
    const key = (eq === -1 ? attr : attr.slice(0, eq)).trim();
    const value = eq === -1 ? "" : attr.slice(eq + 1).trim();
    if (/^domain$/i.test(key)) continue;
    if (/^path$/i.test(key)) {
      const scoped = !value || value === "/" ? prefix : `${prefix}${value.startsWith("/") ? value : `/${value}`}`;
      kept.push(`Path=${scoped}`);
      pathSet = true;
      continue;
    }
    kept.push(eq === -1 ? key : `${key}=${value}`);
  }
  if (!pathSet) kept.push(`Path=${prefix}`);
  return kept.join("; ");
}

export function injectBaseHref(html: string, tunnelId: string): string {
  const tag = `<base href="${previewPrefix(tunnelId)}/">`;
  if (/<base\b/i.test(html)) return html.replace(/<base\b[^>]*>/i, tag);
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (open) => `${open}${tag}`);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (open) => `${open}<head>${tag}</head>`);
  return `${tag}${html}`;
}

export function rewriteHtmlUrls(html: string, tunnelId: string): string {
  const prefix = previewPrefix(tunnelId);
  return html.replace(/\b(href|src|action)\s*=\s*(["'])(\/(?!\/)[^"']*)/gi, (_match, attr: string, quote: string, path: string) => {
    if (path === prefix || path.startsWith(`${prefix}/`)) return `${attr}=${quote}${path}`;
    return `${attr}=${quote}${prefix}${path}`;
  });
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

export async function proxyPreviewHttp(
  tunnels: TunnelManager,
  tunnelId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const original = (req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? "/";
  req.url = stripPreviewPrefix(original, tunnelId);
  await proxyRootHttp(tunnels, tunnelId, req, res, "preview");
}

export async function proxyPreviewUpgrade(
  tunnels: TunnelManager,
  tunnelId: string,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<void> {
  req.url = stripPreviewPrefix(req.url ?? "/", tunnelId);
  await proxyRootUpgrade(tunnels, tunnelId, req, socket, head);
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
