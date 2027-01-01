import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import zlib from "node:zlib";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Duplex } from "node:stream";
import { promisify } from "node:util";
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
      sendTunnelError(res, err instanceof Error ? err.message : "Tunnel proxy failed");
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
  const startedAt = Date.now();
  let stream: ClientChannel | undefined;
  let tlsSocket: tls.TLSSocket | undefined;
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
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
    logTunnel(tunnelId, "forward-open", `${live.targetIp}:${live.targetPort} ms=${Date.now() - startedAt}`);
    const socket = useTls ? (tlsSocket = await wrapTls(stream, live.targetIp)) : stream;
    if (useTls) logTunnel(tunnelId, "tls", `ms=${Date.now() - startedAt}`);
    // Keep the SSH/TLS write side open until the router response finishes.
    // Ending the ClientRequest must not send CHANNEL_EOF or TLS close-notify.
    const held = holdUpstreamOpen(socket);
    let accepted = true;
    let answered = false;

    await new Promise<void>((resolve, reject) => {
      const headers = filterRequestHeaders(req.headers, live, false);
      if (mode === "preview" && headers["accept-encoding"] == null && headers["Accept-Encoding"] == null) {
        // GL.iNet and similar routers 302 script requests that omit Accept-Encoding.
        // HTML is decompressed before rewrite; other responses keep Content-Encoding.
        headers["accept-encoding"] = "gzip, deflate, br";
      }
      // Node 22 ignores options.createConnection when agent is false and dials
      // host:port from this NIC. Pin a one-shot Agent to the held-open SSH
      // forward so HTTP is written there without half-closing the channel.
      const agent = new http.Agent({ keepAlive: false });
      agent.createConnection = () => held as unknown as net.Socket;
      let reqTimer: NodeJS.Timeout | undefined;
      let settled = false;
      const clearReqTimer = () => {
        if (reqTimer) {
          clearTimeout(reqTimer);
          reqTimer = undefined;
        }
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        clearReqTimer();
        resolve();
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearReqTimer();
        logTunnel(tunnelId, "error", `${err.message} ms=${Date.now() - startedAt}`);
        sendTunnelError(res, err.message);
        reject(err);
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
          answered = true;
          clearReqTimer();
          const status = upstreamRes.statusCode ?? 502;
          logTunnel(tunnelId, "first-byte", `status=${status} ms=${Date.now() - startedAt}`);
          const outHeaders = rewriteResponseHeaders(upstreamRes.headers, live, mode);
          const contentType = String(upstreamRes.headers["content-type"] ?? "");
          const done = () => {
            logTunnel(tunnelId, "done", `status=${status} ms=${Date.now() - startedAt}`);
            finish();
          };
          if (mode === "preview" && /text\/html/i.test(contentType)) {
            const chunks: Buffer[] = [];
            upstreamRes.on("data", (chunk: Buffer) => chunks.push(chunk));
            upstreamRes.on("end", () => {
              void (async () => {
                try {
                  const raw = Buffer.concat(chunks);
                  const decoded = await decodePreviewBody(raw, String(upstreamRes.headers["content-encoding"] ?? ""));
                  const html = rewritePreviewHtml(decoded.toString("utf8"), live.id);
                  delete outHeaders["content-encoding"];
                  delete outHeaders["etag"];
                  delete outHeaders["Content-Encoding"];
                  delete outHeaders["ETag"];
                  outHeaders["content-length"] = Buffer.byteLength(html);
                  res.writeHead(status, outHeaders);
                  res.end(html);
                  done();
                } catch (err) {
                  fail(err instanceof Error ? err : new Error(String(err)));
                }
              })();
            });
            upstreamRes.on("error", (err) => fail(err));
            return;
          }
          res.writeHead(status, outHeaders);
          upstreamRes.pipe(res);
          res.on("finish", done);
          upstreamRes.on("error", (err) => fail(err));
        },
      );
      // ssh2 ClientChannel is a Duplex without socket.setTimeout(). Node's
      // ClientRequest.setTimeout() forwards to that method and crashes preview.
      reqTimer = setTimeout(() => {
        const message = accepted && !answered ? ROUTER_NO_RESPONSE_MESSAGE : "Upstream tunnel request timed out";
        upstream.destroy(new Error(message));
      }, 30_000);
      reqTimer.unref?.();
      upstream.on("error", (err) => fail(err));
      upstream.on("close", () => {
        clearReqTimer();
      });
      const abort = () => {
        if (res.writableEnded) return;
        upstream.destroy();
        finish();
      };
      req.on("aborted", abort);
      res.on("close", abort);
      const method = (req.method ?? "GET").toUpperCase();
      if (method === "GET" || method === "HEAD") {
        // Bodyless requests: finish the HTTP message without EOF on the SSH channel.
        if (typeof req.resume === "function") req.resume();
        upstream.end();
      } else {
        req.pipe(upstream);
      }
      upstream.once("finish", () => {
        logTunnel(tunnelId, "request-sent", `${method} ${targetPath} ms=${Date.now() - startedAt}`);
      });
    }).catch(() => undefined);
  } catch (err) {
    const message = tunnelConnectFailureMessage(err, useTls);
    logTunnel(tunnelId, "error", `${message} ms=${Date.now() - startedAt}`);
    sendTunnelError(res, message);
  } finally {
    cleanup();
  }
}

export const ROUTER_NO_RESPONSE_MESSAGE =
  "The router accepted the connection but never answered. Its web interface may be hung; restart the router.";

export function tunnelConnectFailureMessage(err: unknown, tlsAttempted: boolean): string {
  const detail = err instanceof Error ? err.message : String(err || "Tunnel forward failed");
  if (detail === ROUTER_NO_RESPONSE_MESSAGE) return detail;
  if (tlsAttempted || /tls|ssl|handshake|certificate/i.test(detail)) {
    return `TLS connection to the router failed: ${detail}`;
  }
  return `Could not connect to the router: ${detail}`;
}

const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);
const inflateRaw = promisify(zlib.inflateRaw);
const brotliDecompress = promisify(zlib.brotliDecompress);

export async function decodePreviewBody(body: Buffer, encoding: string): Promise<Buffer> {
  const enc = encoding.trim().toLowerCase();
  if (!enc || enc === "identity") return body;
  if (enc === "gzip" || enc === "x-gzip") return gunzip(body);
  if (enc === "deflate") {
    try {
      return await inflate(body);
    } catch {
      return inflateRaw(body);
    }
  }
  if (enc === "br") return brotliDecompress(body);
  return body;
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
  return `<!doctype html><html><head><meta charset="utf-8"><title>Tunnel unavailable</title></head><body style="font-family:sans-serif;background:#111;color:#eee;padding:24px"><h1>Tunnel preview unavailable</h1><p>${safe}</p><p>The router did not return a page through this tunnel. Retry in a moment, or open the tunnel port in a new tab.</p></body></html>`;
}

function sendTunnelError(res: ServerResponse, message: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.statusCode = 502;
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(tunnelErrorPage(message));
}

function logTunnel(tunnelId: string, stage: string, detail: string): void {
  console.log(`[tunnel] id=${tunnelId} stage=${stage} ${detail}`);
}

/**
 * Node's HTTP client ends the socket it was given when a request finishes or
 * the agent declines keep-alive. On an ssh2 channel that end() sends
 * CHANNEL_EOF, and on TLS it sends close-notify. Some routers then never
 * reply. Forward writes, but swallow end() until the proxy closes the channel
 * after the downstream response.
 */
function holdUpstreamOpen(upstream: Duplex): Duplex {
  const held = new Duplex({
    read() {},
    write(chunk, encoding, callback) {
      upstream.write(chunk, encoding, callback);
    },
    final(callback) {
      callback();
    },
    destroy(err, callback) {
      upstream.destroy(err ?? undefined);
      callback(err);
    },
  });
  upstream.on("data", (chunk: Buffer) => {
    held.push(chunk);
  });
  upstream.on("end", () => {
    held.push(null);
  });
  upstream.on("error", (err: Error) => {
    held.destroy(err);
  });
  held.on("error", () => undefined);
  const socketish = held as Duplex & {
    setKeepAlive?: () => Duplex;
    setTimeout?: () => Duplex;
    setNoDelay?: () => Duplex;
  };
  socketish.setKeepAlive = () => held;
  socketish.setTimeout = () => held;
  socketish.setNoDelay = () => held;
  return held;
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

export function tunnelHostHeader(targetIp: string, targetPort: number): string {
  if (targetPort === 80 || targetPort === 443) return targetIp;
  return `${targetIp}:${targetPort}`;
}

export function filterRequestHeaders(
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
    // Preview keeps Accept-Encoding. Callers pass dropEncoding false so JS/CSS
    // responses can stay compressed and routers that require the header still answer.
    if (lower === "authorization") continue;
    if (lower === "cookie") {
      const kept = stripDashboardCookies(Array.isArray(value) ? value.join("; ") : String(value));
      if (kept) out[key] = kept;
      continue;
    }
    out[key] = value;
  }
  out.host = tunnelHostHeader(live.targetIp, live.targetPort);
  return out;
}

function stripDashboardCookies(cookieHeader: string): string {
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      const name = part.split("=")[0]?.trim().toLowerCase();
      return Boolean(name) && name !== "dhd_session";
    })
    .join("; ");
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
  const prefixed = (path: string) => {
    if (path === prefix || path.startsWith(`${prefix}/`)) return path;
    return `${prefix}${path}`;
  };
  let out = html.replace(/\b(href|src|action)\s*=\s*(["'])(\/(?!\/)[^"']*)/gi, (_match, attr: string, quote: string, path: string) => {
    return `${attr}=${quote}${prefixed(path)}`;
  });
  out = out.replace(/url\(\s*(["']?)(\/(?!\/)[^"')]+)\1\s*\)/gi, (_match, quote: string, path: string) => {
    return `url(${quote}${prefixed(path)}${quote})`;
  });
  out = out.replace(
    /(<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["'][^"']*url=)(\/(?!\/)[^"']*)/gi,
    (_match, start: string, path: string) => `${start}${prefixed(path)}`,
  );
  out = out.replace(
    /\b(location(?:\.href)?|location\.(?:assign|replace)|fetch)\s*(\(|=)\s*(["'])(\/(?!\/)[^"']*)\3/gi,
    (_match, target: string, sep: string, quote: string, path: string) => `${target}${sep}${quote}${prefixed(path)}${quote}`,
  );
  return out;
}

export function rewritePreviewHtml(html: string, tunnelId: string): string {
  return injectPreviewShim(injectBaseHref(rewriteHtmlUrls(html, tunnelId), tunnelId), tunnelId);
}

export function injectPreviewShim(html: string, tunnelId: string): string {
  const prefix = previewPrefix(tunnelId);
  const shim = `<script data-dhd-preview-shim>(function(){var p=${JSON.stringify(prefix)};function fix(u){try{if(typeof u!=="string")return u;if(u.startsWith(p+"/")||u===p)return u;if(u.startsWith("/")&&!u.startsWith("//"))return p+u;var x=new URL(u,location.href);if(x.origin===location.origin&&x.pathname.indexOf(p)!==0)return p+(x.pathname||"/")+x.search+x.hash;}catch(e){}return u;}var f=window.fetch;if(f)window.fetch=function(i,n){if(typeof i==="string")i=fix(i);else if(i&&typeof i.url==="string")i=new Request(fix(i.url),i);return f.call(this,i,n);};var o=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){arguments[1]=fix(String(u));return o.apply(this,arguments);};var a=Location.prototype.assign,r=Location.prototype.replace;Location.prototype.assign=function(u){return a.call(this,fix(String(u)));};Location.prototype.replace=function(u){return r.call(this,fix(String(u)));};})();</script>`;
  if (html.includes("data-dhd-preview-shim")) return html;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (open) => `${open}${shim}`);
  return `${shim}${html}`;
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
