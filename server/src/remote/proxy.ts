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
  const prefix = proxyPrefix(tunnel.id);
  try {
    if (location.startsWith("/")) return `${prefix}${location}`;
    const parsed = new URL(location);
    const sameHost =
      parsed.hostname === tunnel.targetIp ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === tunnel.targetIp;
    if (sameHost || parsed.port === String(tunnel.targetPort) || (!parsed.port && (parsed.protocol === "http:" || parsed.protocol === "https:"))) {
      if (
        parsed.hostname === tunnel.targetIp ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost"
      ) {
        return `${prefix}${parsed.pathname}${parsed.search}${parsed.hash}`;
      }
    }
    return location;
  } catch {
    return location.startsWith("/") ? `${prefix}${location}` : location;
  }
}

export function rewriteSetCookie(cookie: string, tunnelId: string): string {
  const prefix = `${proxyPrefix(tunnelId)}/`;
  if (/;\s*path=/i.test(cookie)) {
    return cookie.replace(/;\s*path=[^;]*/i, `; Path=${prefix}`);
  }
  return `${cookie}; Path=${prefix}`;
}

export function injectBaseHref(html: string, tunnelId: string): string {
  const base = `<base href="${proxyPrefix(tunnelId)}/">`;
  if (/<base\s/i.test(html)) {
    return html.replace(/<base\s[^>]*>/i, base);
  }
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (match) => `${match}${base}`);
  }
  return `${base}${html}`;
}

export function rewriteHtmlUrls(html: string, tunnelId: string): string {
  const prefix = proxyPrefix(tunnelId);
  return html.replace(/\b(href|src|action)=["']\/(?!\/)/gi, (_match, attr: string) => `${attr}="${prefix}/`);
}

export async function proxyTunnelHttp(
  tunnels: TunnelManager,
  tunnelId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const live = tunnels.getLive(tunnelId);
  if (!live) {
    res.statusCode = 404;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "Tunnel not found" }));
    return;
  }
  tunnels.touchById(tunnelId);
  const targetPath = stripProxyPrefix(req.url ?? "/", tunnelId);
  const useTls = live.targetPort === 443 || live.targetPort === 8443;
  const stream = await openForward(live.conn, live.targetIp, live.targetPort);
  const socket = useTls ? await wrapTls(stream, live.targetIp) : stream;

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
        createConnection: () => socket as never,
        rejectUnauthorized: false,
        servername: live.targetIp,
      },
      (upstreamRes) => {
        const outHeaders = rewriteResponseHeaders(upstreamRes.headers, live);
        const contentType = String(upstreamRes.headers["content-type"] ?? "");
        const rewriteBody = /text\/html/i.test(contentType);
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
        if (!rewriteBody) {
          upstreamRes.pipe(res);
          upstreamRes.on("end", resolve);
          upstreamRes.on("error", reject);
          return;
        }
        const chunks: Buffer[] = [];
        upstreamRes.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        upstreamRes.on("end", () => {
          const html = Buffer.concat(chunks).toString("utf8");
          const rewritten = rewriteHtmlUrls(injectBaseHref(html, live.id), live.id);
          res.end(rewritten);
          resolve();
        });
        upstreamRes.on("error", reject);
      },
    );
    upstream.on("error", (err) => {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: err.message }));
      } else {
        res.end();
      }
      reject(err);
    });
    req.pipe(upstream);
  }).catch(() => undefined);
}

export async function proxyTunnelUpgrade(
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
  const stream = await openForward(live.conn, live.targetIp, live.targetPort);
  const useTls = live.targetPort === 443 || live.targetPort === 8443;
  const upstream = useTls ? await wrapTls(stream, live.targetIp) : stream;
  const targetPath = stripProxyPrefix(req.url ?? "/", tunnelId);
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
  const close = () => {
    socket.destroy();
    if (typeof (upstream as ClientChannel).close === "function") (upstream as ClientChannel).close();
    else (upstream as Duplex).destroy();
  };
  socket.on("error", close);
  upstream.on("error", close);
  socket.on("close", close);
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
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower === "content-length" || lower === "content-encoding") continue;
    if (lower === "location" && typeof value === "string") {
      out.location = rewriteLocation(value, live);
      continue;
    }
    if (lower === "set-cookie") {
      const cookies = Array.isArray(value) ? value : [String(value)];
      out["set-cookie"] = cookies.map((cookie) => rewriteSetCookie(cookie, live.id));
      continue;
    }
    out[key] = value;
  }
  return out;
}
