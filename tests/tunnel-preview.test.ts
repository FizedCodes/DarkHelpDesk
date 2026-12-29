import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { TunnelManager } from "../server/src/remote/tunnels.js";
import { previewPathFromFrameLocation } from "../client/src/pages/TunnelPage.js";
import {
  injectBaseHref,
  proxyPreviewHttp,
  rewriteHtmlUrls,
  rewriteLocation,
  rewriteSetCookie,
  stripFrameAncestors,
  stripFrameHeaders,
  tlsServerName,
} from "../server/src/remote/proxy.js";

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

function listen(server: http.Server): Promise<number> {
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
});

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
