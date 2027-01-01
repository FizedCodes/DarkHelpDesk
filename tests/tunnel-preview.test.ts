import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { TunnelManager } from "../server/src/remote/tunnels.js";
import { previewPathFromFrameLocation } from "../client/src/pages/TunnelPage.js";
import zlib from "node:zlib";
import {
  ROUTER_NO_RESPONSE_MESSAGE,
  decodePreviewBody,
  filterRequestHeaders,
  injectBaseHref,
  proxyPreviewHttp,
  rewriteHtmlUrls,
  rewriteLocation,
  rewritePreviewHtml,
  rewriteSetCookie,
  stripFrameAncestors,
  stripFrameHeaders,
  tlsServerName,
  tunnelConnectFailureMessage,
  tunnelHostHeader,
} from "../server/src/remote/proxy.js";
import { Duplex } from "node:stream";

vi.mock("../server/src/ssh/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/src/ssh/client.js")>();
  return {
    ...actual,
    openForward: vi.fn(),
  };
});

const { openForward } = await import("../server/src/ssh/client.js");

const servers: http.Server[] = [];
const sockets: net.Socket[] = [];

afterEach(async () => {
  vi.mocked(openForward).mockReset();
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        }),
    ),
  );
});

function listen(server: http.Server | net.Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve(address.port);
    });
    server.on("error", reject);
  });
}

function connectHosts(spy: { mock: { calls: unknown[][] } }): string[] {
  const hosts: string[] = [];
  for (const args of spy.mock.calls) {
    const first = args[0];
    if (typeof first === "object" && first && "host" in first) {
      hosts.push(String((first as { host?: unknown }).host ?? ""));
    } else if (typeof args[1] === "string") {
      hosts.push(args[1]);
    } else if (typeof first === "number" && typeof args[1] === "string") {
      hosts.push(args[1]);
    }
  }
  return hosts;
}

describe("LAN tunnel TLS and same-origin preview rewrites", () => {
  it("omits TLS servername for IPv4 and IPv6 literals and keeps hostnames", () => {
    expect(tlsServerName("10.0.0.1")).toBeUndefined();
    expect(tlsServerName("::1")).toBeUndefined();
    expect(tlsServerName("router.local")).toBe("router.local");
  });

  it("strips x-frame-options and CSP frame-ancestors including report-only", () => {
    const headers = stripFrameHeaders({
      "content-type": "text/html",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'self'; frame-ancestors 'none'; img-src *",
      "content-security-policy-report-only": "frame-ancestors 'none'; script-src 'self'",
    });
    expect(headers["x-frame-options"]).toBeUndefined();
    expect(String(headers["content-security-policy"])).toContain("default-src 'self'");
    expect(String(headers["content-security-policy"])).not.toMatch(/frame-ancestors/i);
    expect(String(headers["content-security-policy-report-only"])).toContain("script-src 'self'");
    expect(String(headers["content-security-policy-report-only"])).not.toMatch(/frame-ancestors/i);
    expect(stripFrameAncestors("frame-ancestors 'none'; default-src 'self'")).toBe("default-src 'self'");
  });

  it("rewrites Location, Set-Cookie, and root-relative HTML links under the preview prefix", () => {
    const tunnel = { id: "abc", targetIp: "10.0.0.1", targetPort: 443 };
    expect(rewriteLocation("/login.php", tunnel)).toBe("/api/tunnels/abc/preview/login.php");
    expect(rewriteLocation("https://10.0.0.1/admin?tab=wan", tunnel)).toBe("/api/tunnels/abc/preview/admin?tab=wan");
    expect(rewriteLocation("https://example.com/out", tunnel)).toBe("https://example.com/out");

    expect(rewriteSetCookie("sid=1; Path=/; Domain=10.0.0.1; HttpOnly", "abc")).toBe(
      "sid=1; Path=/api/tunnels/abc/preview; HttpOnly",
    );
    expect(rewriteSetCookie("sid=1; Path=/cgi-bin; Secure", "abc")).toBe("sid=1; Path=/api/tunnels/abc/preview/cgi-bin; Secure");

    const html = injectBaseHref(
      rewriteHtmlUrls(
        '<html><head></head><body><a href="/login.php">in</a><img src="/logo.png"><form action="/login.php"></form><script src="//cdn.example/app.js"></script></body></html>',
        "abc",
      ),
      "abc",
    );
    expect(html).toContain('<base href="/api/tunnels/abc/preview/">');
    expect(html).toContain('href="/api/tunnels/abc/preview/login.php"');
    expect(html).toContain('src="/api/tunnels/abc/preview/logo.png"');
    expect(html).toContain('action="/api/tunnels/abc/preview/login.php"');
    expect(html).toContain('src="//cdn.example/app.js"');

    const rewritten = rewritePreviewHtml(
      '<html><head><meta http-equiv="refresh" content="0;url=/status.asp"><style>body{background:url(/img/bg.png)}</style></head><body><script>location.href="/login.php";fetch("/api/wan")</script></body></html>',
      "abc",
    );
    expect(rewritten).toContain("url(/api/tunnels/abc/preview/img/bg.png)");
    expect(rewritten).toContain("url=/api/tunnels/abc/preview/status.asp");
    expect(rewritten).toContain('location.href="/api/tunnels/abc/preview/login.php"');
    expect(rewritten).toContain('fetch("/api/tunnels/abc/preview/api/wan")');
    expect(rewritten).toContain("data-dhd-preview-shim");
    expect(rewritten).toContain('<base href="/api/tunnels/abc/preview/">');
  });

  it("drops the dashboard session cookie and bearer token and omits default Host ports", () => {
    const live = { id: "abc", targetIp: "10.0.0.1", targetPort: 443 } as never;
    const headers = filterRequestHeaders(
      {
        host: "lab.local",
        cookie: "dhd_session=dashboard-secret; routerSid=abc",
        authorization: "Bearer dashboard-secret",
        accept: "text/html",
      },
      live,
      true,
    );
    expect(headers.cookie).toBe("routerSid=abc");
    expect(headers.authorization).toBeUndefined();
    expect(String(headers.cookie)).not.toContain("dashboard-secret");
    expect(headers.host).toBe("10.0.0.1");
    const kept = filterRequestHeaders({ "accept-encoding": "gzip, deflate, br" }, live, false);
    expect(kept["accept-encoding"]).toBe("gzip, deflate, br");
    expect(tunnelHostHeader("10.0.0.1", 80)).toBe("10.0.0.1");
    expect(tunnelHostHeader("10.0.0.1", 443)).toBe("10.0.0.1");
    expect(tunnelHostHeader("10.0.0.1", 8080)).toBe("10.0.0.1:8080");
  });

  it("proxies preview HTTP through the SSH forward socket without dialing the target IP", async () => {
    const html = '<html><head></head><body><a href="/login.php">router</a></body></html>';
    const target = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    const targetListenPort = await listen(target);

    vi.mocked(openForward).mockImplementation(async (_conn, dstHost, dstPort) => {
      expect(dstHost).toBe("10.0.0.1");
      expect(dstPort).toBe(80);
      const socket = net.connect({ host: "127.0.0.1", port: targetListenPort });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      });
      return socket as never;
    });

    const connectSpy = vi.spyOn(net, "connect");
    const createConnectionSpy = vi.spyOn(net, "createConnection");

    const tunnels = {
      getLive: (id: string) =>
        id === "tun-preview"
          ? {
              id: "tun-preview",
              targetIp: "10.0.0.1",
              targetPort: 80,
              conn: {},
            }
          : undefined,
      touchById: () => undefined,
      beginForward: () => true,
      endForward: () => undefined,
      ensureConn: async () => ({}),
      reconnect: async () => ({}),
    } as unknown as TunnelManager;

    const preview = http.createServer((req, res) => {
      (req as typeof req & { originalUrl?: string }).originalUrl = req.url ?? "/";
      void proxyPreviewHttp(tunnels, "tun-preview", req, res);
    });
    const previewPort = await listen(preview);

    const response = await fetch(`http://127.0.0.1:${previewPort}/api/tunnels/tun-preview/preview/`);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain('<base href="/api/tunnels/tun-preview/preview/">');
    expect(body).toContain('href="/api/tunnels/tun-preview/preview/login.php"');
    expect(vi.mocked(openForward)).toHaveBeenCalledTimes(1);
    expect(connectHosts(connectSpy)).not.toContain("10.0.0.1");
    expect(connectHosts(createConnectionSpy)).not.toContain("10.0.0.1");
  });

  it("still loads a router that ignores the request when the client half-closes early", async () => {
    const router = net.createServer((socket) => {
      let buf = Buffer.alloc(0);
      let sawEof = false;
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!buf.includes("\r\n\r\n")) return;
        setTimeout(() => {
          if (sawEof || socket.destroyed) return;
          const body = "<html><head></head><body>half-close-ok</body></html>";
          socket.end(
            `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
          );
        }, 80);
      });
      socket.on("end", () => {
        sawEof = true;
      });
    });
    const routerPort = await listen(router);
    let endedBeforeReply = false;
    let replied = false;

    vi.mocked(openForward).mockImplementation(async () => {
      const socket = net.connect({ host: "127.0.0.1", port: routerPort });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      });
      const duplex = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          socket.write(chunk, cb);
        },
        final(cb) {
          if (!replied) endedBeforeReply = true;
          socket.end();
          cb();
        },
        destroy(err, cb) {
          socket.destroy();
          cb(err);
        },
      });
      socket.on("data", (chunk) => duplex.push(chunk));
      socket.on("end", () => {
        replied = true;
        duplex.push(null);
      });
      socket.on("error", (err) => duplex.destroy(err));
      return duplex as never;
    });

    const tunnels = previewTunnels("tun-half");
    const preview = http.createServer((req, res) => {
      (req as typeof req & { originalUrl?: string }).originalUrl = req.url ?? "/";
      void proxyPreviewHttp(tunnels, "tun-half", req, res);
    });
    const previewPort = await listen(preview);
    const response = await fetch(`http://127.0.0.1:${previewPort}/api/tunnels/tun-half/preview/`);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain("half-close-ok");
    expect(endedBeforeReply).toBe(false);
  });

  it("does not forward dashboard credentials to the router and returns an HTML error page", async () => {
    let seenCookie = "";
    let seenAuth = "";
    let seenHost = "";
    const target = http.createServer((req, res) => {
      seenCookie = String(req.headers.cookie ?? "");
      seenAuth = String(req.headers.authorization ?? "");
      seenHost = String(req.headers.host ?? "");
      req.socket.destroy();
    });
    const targetPort = await listen(target);
    vi.mocked(openForward).mockImplementation(async () => {
      const socket = net.connect({ host: "127.0.0.1", port: targetPort });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      });
      return socket as never;
    });

    const tunnels = previewTunnels("tun-headers");
    const preview = http.createServer((req, res) => {
      (req as typeof req & { originalUrl?: string }).originalUrl = req.url ?? "/";
      void proxyPreviewHttp(tunnels, "tun-headers", req, res);
    });
    const previewPort = await listen(preview);
    const response = await fetch(`http://127.0.0.1:${previewPort}/api/tunnels/tun-headers/preview/`, {
      headers: {
        cookie: "dhd_session=dashboard-secret; routerSid=keep",
        authorization: "Bearer dashboard-secret",
      },
    });
    const body = await response.text();
    expect(seenCookie).toBe("routerSid=keep");
    expect(seenCookie).not.toContain("dashboard-secret");
    expect(seenAuth).toBe("");
    expect(seenHost).toBe("10.0.0.1");
    expect(response.status).toBe(502);
    expect(response.headers.get("content-type") ?? "").toMatch(/text\/html/);
    expect(body).toContain("Tunnel preview unavailable");
    expect(body).not.toContain("dashboard-secret");
  });

  it("keeps Accept-Encoding so a router that 302s bare script requests still serves JS", async () => {
    const seen: string[] = [];
    const router = http.createServer((req, res) => {
      const encoding = String(req.headers["accept-encoding"] ?? "");
      seen.push(`${req.url} ${encoding}`);
      if (req.url === "/js/app.js" && !encoding) {
        res.writeHead(302, { Location: "/" });
        res.end();
        return;
      }
      if (req.url === "/js/app.js") {
        const body = "console.log('router-js')";
        res.writeHead(200, { "Content-Type": "application/javascript", "Content-Length": body.length });
        res.end(body);
        return;
      }
      const html = "<html><head></head><body><script src=\"/js/app.js\"></script></body></html>";
      res.writeHead(200, { "Content-Type": "text/html", "Content-Length": Buffer.byteLength(html) });
      res.end(html);
    });
    const routerPort = await listen(router);
    vi.mocked(openForward).mockImplementation(async () => {
      const socket = net.connect({ host: "127.0.0.1", port: routerPort });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      });
      return socket as never;
    });
    const tunnels = previewTunnels("tun-gzip-js");
    const preview = http.createServer((req, res) => {
      (req as typeof req & { originalUrl?: string }).originalUrl = req.url ?? "/";
      void proxyPreviewHttp(tunnels, "tun-gzip-js", req, res);
    });
    const previewPort = await listen(preview);
    const page = await fetch(`http://127.0.0.1:${previewPort}/api/tunnels/tun-gzip-js/preview/`);
    expect(page.status).toBe(200);
    const script = await fetch(`http://127.0.0.1:${previewPort}/api/tunnels/tun-gzip-js/preview/js/app.js`);
    expect(script.status).toBe(200);
    expect(await script.text()).toContain("router-js");
    expect(seen.some((row) => row.startsWith("/js/app.js ") && row.includes("gzip"))).toBe(true);
  });

  it("decompresses gzip HTML before rewriting preview links and drops stale encoding headers", async () => {
    const html = "<html><head></head><body><a href=\"/login.php\">login</a></body></html>";
    const gz = zlib.gzipSync(html);
    const router = http.createServer((req, res) => {
      expect(String(req.headers["accept-encoding"] ?? "")).toMatch(/gzip/);
      res.writeHead(200, {
        "Content-Type": "text/html",
        "Content-Encoding": "gzip",
        "Content-Length": gz.length,
        ETag: "\"stale\"",
      });
      res.end(gz);
    });
    const routerPort = await listen(router);
    vi.mocked(openForward).mockImplementation(async () => {
      const socket = net.connect({ host: "127.0.0.1", port: routerPort });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      });
      return socket as never;
    });
    const tunnels = previewTunnels("tun-gzip-html");
    const preview = http.createServer((req, res) => {
      (req as typeof req & { originalUrl?: string }).originalUrl = req.url ?? "/";
      void proxyPreviewHttp(tunnels, "tun-gzip-html", req, res);
    });
    const previewPort = await listen(preview);
    const response = await fetch(`http://127.0.0.1:${previewPort}/api/tunnels/tun-gzip-html/preview/`);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("etag")).toBeNull();
    expect(body).toContain('href="/api/tunnels/tun-gzip-html/preview/login.php"');
    expect(body).toContain('<base href="/api/tunnels/tun-gzip-html/preview/">');
    const decoded = await decodePreviewBody(gz, "gzip");
    expect(decoded.toString("utf8")).toBe(html);
  });

  it("names a hung router separately from connect and TLS failures", () => {
    expect(ROUTER_NO_RESPONSE_MESSAGE).toBe(
      "The router accepted the connection but never answered. Its web interface may be hung; restart the router.",
    );
    expect(tunnelConnectFailureMessage(new Error("connect ECONNREFUSED"), false)).toMatch(/^Could not connect to the router:/);
    expect(tunnelConnectFailureMessage(new Error("handshake failure"), true)).toMatch(/^TLS connection to the router failed:/);
    expect(tunnelConnectFailureMessage(new Error(ROUTER_NO_RESPONSE_MESSAGE), false)).toBe(ROUTER_NO_RESPONSE_MESSAGE);
  });
});

function previewTunnels(id: string): TunnelManager {
  return {
    getLive: (tunnelId: string) =>
      tunnelId === id
        ? {
            id,
            targetIp: "10.0.0.1",
            targetPort: 80,
            conn: {},
          }
        : undefined,
    touchById: () => undefined,
    beginForward: () => true,
    endForward: () => undefined,
    ensureConn: async () => ({}),
    reconnect: async () => ({}),
  } as unknown as TunnelManager;
}

describe("LAN tunnel mini-browser path bar", () => {
  it("ignores about:blank and non-preview iframe URLs", () => {
    expect(previewPathFromFrameLocation("abc", { href: "about:blank", pathname: "/blank", search: "" })).toBeNull();
    expect(previewPathFromFrameLocation("abc", { href: "about:blank", pathname: "blank", search: "" })).toBeNull();
    expect(previewPathFromFrameLocation("abc", { href: "https://example.com/", pathname: "/", search: "" })).toBeNull();
    expect(
      previewPathFromFrameLocation("abc", {
        href: "http://lab.local/api/tunnels/abc/preview/",
        pathname: "/api/tunnels/abc/preview/",
        search: "",
      }),
    ).toBe("/");
    expect(
      previewPathFromFrameLocation("abc", {
        href: "http://lab.local/api/tunnels/abc/preview/login.php?tab=wan",
        pathname: "/api/tunnels/abc/preview/login.php",
        search: "?tab=wan",
      }),
    ).toBe("/login.php?tab=wan");
  });
});
