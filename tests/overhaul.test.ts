import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { planRoutes } from "../server/src/ssh/routes.js";
import { socks5Connect } from "../server/src/ssh/socks.js";
import { parseScanProgress, SizeScanStore } from "../server/src/remote/scan.js";
import { injectBaseHref, rewriteLocation, rewriteSetCookie, stripProxyPrefix } from "../server/src/remote/proxy.js";
import { TunnelManager } from "../server/src/remote/tunnels.js";
import { VncProgressStore } from "../server/src/remote/vnc-progress.js";
import { fetchZeroTierMembers } from "../server/src/zerotier/discover.js";
import type { SshGateway } from "../server/src/ssh/client.js";
import type { FriendHost } from "../server/src/types.js";
import { makeTempEnv, sampleHost } from "./helpers.js";

const host: FriendHost = {
  id: "host-1",
  name: "Alex",
  hostname: "ALEX-PC",
  zerotierIp: "10.241.0.10",
  sshUsername: "alex",
  sshPort: 22,
  sshKeyPath: "/tmp/missing-key",
  notes: "",
  routes: { lab: { host: "10.241.0.10", port: 22 }, grokbot: { host: "127.0.0.1", port: 2201 } },
  routeOverride: "inherit",
  primaryRoute: "lab",
  autoFailover: true,
};

function listenSocks(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = net.createServer((socket) => {
    let stage: "greeting" | "connect" | "pipe" = "greeting";
    let dest: net.Socket | null = null;
    let pending = Buffer.alloc(0);
    const handle = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      if (stage === "greeting") {
        if (pending.length < 3) return;
        pending = pending.subarray(3);
        socket.write(Buffer.from([0x05, 0x00]));
        stage = "connect";
      }
      if (stage === "connect") {
        if (pending.length < 10) return;
        const port = pending.readUInt16BE(8);
        const ip = `${pending[4]}.${pending[5]}.${pending[6]}.${pending[7]}`;
        pending = Buffer.alloc(0);
        dest = net.connect(port, ip, () => {
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          stage = "pipe";
          dest?.pipe(socket);
          socket.pipe(dest!);
        });
        dest.on("error", () => socket.destroy());
      }
    };
    socket.on("data", handle);
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("socks bind failed"));
        return;
      }
      resolve({
        port: address.port,
        close: () =>
          new Promise((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}

describe("SOCKS5 dialer and Lab Docker bridge", () => {
  it("plans a single Lab SOCKS5 attempt and ignores legacy reverse-forward ports", () => {
    const plan = planRoutes(host, "grokbot", { enabled: true, host: "127.0.0.1", port: 1080 });
    expect(plan.attempts).toHaveLength(1);
    expect(plan.attempts[0]?.socks5).toEqual({ enabled: true, host: "127.0.0.1", port: 1080 });
    expect(plan.attempts[0]?.endpoint).toEqual({ host: "10.241.0.10", port: 22 });
  });

  it("uses the direct Lab endpoint when SOCKS5 is disabled", () => {
    const plan = planRoutes(host, "lab", { enabled: false, host: "127.0.0.1", port: 1080 });
    expect(plan.attempts).toHaveLength(1);
    expect(plan.attempts[0]?.endpoint).toEqual({ host: "10.241.0.10", port: 22 });
    expect(plan.attempts[0]?.socks5).toBeUndefined();
  });

  it("opens a TCP session through a local SOCKS5 proxy", async () => {
    const echo = net.createServer((socket) => socket.on("data", (chunk) => socket.write(chunk)));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", () => resolve()));
    const echoPort = (echo.address() as net.AddressInfo).port;
    const socks = await listenSocks();
    const client = await socks5Connect({ host: "127.0.0.1", port: socks.port }, { host: "127.0.0.1", port: echoPort });
    const echoed = await new Promise<string>((resolve, reject) => {
      client.on("data", (chunk) => resolve(chunk.toString("utf8")));
      client.on("error", reject);
      client.write("socks-ok");
    });
    expect(echoed).toBe("socks-ok");
    client.destroy();
    await socks.close();
    await new Promise<void>((resolve) => echo.close(() => resolve()));
  });
});

describe("ZeroTier discovery", () => {
  it("returns authorized 10.241 members and never needs the token in the result", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify([
          {
            nodeId: "abcdef1234",
            name: "Blair-PC",
            online: true,
            config: { authorized: true, ipAssignments: ["10.241.0.22"] },
          },
          {
            nodeId: "ffff",
            name: "Unauthorized",
            config: { authorized: false, ipAssignments: ["10.241.0.23"] },
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;
    const discovery = await fetchZeroTierMembers("8056c2e21c000001", "secret-token", fetchImpl);
    expect(discovery.members).toHaveLength(1);
    expect(discovery.members[0]?.zerotierIp).toBe("10.241.0.22");
    expect(JSON.stringify(discovery)).not.toContain("secret-token");
  });

  it("stores ZeroTier settings without returning the token", async () => {
    const { app } = await makeTempEnv();
    const saved = await request(app).put("/api/settings/zerotier").send({
      networkId: "8056c2e21c000001",
      apiToken: "super-secret-token",
    });
    expect(saved.status).toBe(200);
    expect(saved.body.zerotierConfigured).toBe(true);
    expect(JSON.stringify(saved.body)).not.toContain("super-secret-token");
    const settings = await request(app).get("/api/settings");
    expect(settings.body.zerotierNetworkId).toBe("8056c2e21c000001");
    expect(settings.body.zerotierConfigured).toBe(true);
    expect(JSON.stringify(settings.body)).not.toContain("super-secret-token");
  });
});

describe("progress stores and proxy rewrites", () => {
  it("tracks folder-scan totals and current folder", () => {
    expect(parseScanProgress("SCAN_TOTAL|4")).toEqual({ total: 4 });
    expect(parseScanProgress("SCAN_CURRENT|2|4|Users")).toEqual({ scanned: 2, total: 4, current: "Users" });
    const store = new SizeScanStore();
    const scan = store.create("host-1", "C:\\");
    store.applyProgress(scan.id, { total: 4, scanned: 1, current: "Windows" });
    expect(store.get(scan.id)?.percent).toBe(25);
    expect(store.get(scan.id)?.current).toBe("Windows");
  });

  it("records VNC connection stages", () => {
    const store = new VncProgressStore();
    const job = store.create("host-1");
    store.stage(job.id, "upload");
    expect(store.get(job.id)?.label).toMatch(/Uploading portable TightVNC/);
    store.succeed(job.id, { sessionId: "sess", password: "abcd1234", monitors: [] });
    expect(store.get(job.id)?.status).toBe("succeeded");
    expect(store.get(job.id)?.percent).toBe(100);
  });

  it("rewrites tunnel proxy locations, cookies, and HTML base paths", () => {
    expect(stripProxyPrefix("/api/tunnels/abc/proxy/cgi-bin/luci", "abc")).toBe("/cgi-bin/luci");
    expect(rewriteLocation("/login", { id: "abc", targetIp: "192.168.1.1", targetPort: 80 })).toBe("/api/tunnels/abc/preview/login");
    expect(rewriteSetCookie("sid=1; Path=/", "abc")).toBe("sid=1; Path=/api/tunnels/abc/preview");
    expect(injectBaseHref("<html><head></head></html>", "abc")).toContain('<base href="/api/tunnels/abc/preview/">');
  });

  it("returns 404 for a missing tunnel proxy and persists SOCKS5 settings", async () => {
    const { app } = await makeTempEnv();
    const missing = await request(app).get("/api/tunnels/does-not-exist/proxy/");
    expect(missing.status).toBe(404);

    const socks = await request(app).put("/api/settings/socks5").send({ enabled: true, host: "127.0.0.1", port: 1080 });
    expect(socks.status).toBe(200);
    expect(socks.body.socks5Enabled).toBe(true);
    const settings = await request(app).get("/api/settings");
    expect(settings.body.socks5Port).toBe(1080);
  });

  it("proxies HTTP through an active tunnel", async () => {
    const site = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html", Location: "/status" });
      res.end("<html><head></head><body>router-ok</body></html>");
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", () => resolve()));
    const sitePort = (site.address() as net.AddressInfo).port;

    const fakeConn = Object.assign(new EventEmitter(), {
      forwardOut(
        _srcIp: string,
        _srcPort: number,
        dstIp: string,
        dstPort: number,
        cb: (err: Error | undefined, stream: net.Socket) => void,
      ) {
        const stream = net.connect(dstPort, dstIp, () => cb(undefined, stream));
        stream.on("error", (err) => cb(err, stream));
      },
      end() {
        // Test double.
      },
    });
    const ssh = {
      connect: async () => ({ conn: fakeConn, route: "lab", endpointHost: "127.0.0.1", endpointPort: 22 }),
    } as unknown as SshGateway;
    const manager = new TunnelManager(ssh, "127.0.0.1", 18200, 18220, 10_000);
    const tunnel = await manager.open(host, "127.0.0.1", sitePort);
    expect(tunnel.proxyPath).toBe(`/api/tunnels/${tunnel.id}/proxy/`);

    const { proxyTunnelHttp } = await import("../server/src/remote/proxy.js");
    const req = new EventEmitter() as http.IncomingMessage;
    req.method = "GET";
    req.url = `${tunnel.proxyPath}`;
    req.headers = { host: "lab:3844" };
    req.pipe = ((dest: NodeJS.WritableStream) => {
      dest.end();
      return dest;
    }) as typeof req.pipe;

    const chunks: Buffer[] = [];
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headersSent: false,
      setHeader() {
        return undefined;
      },
      writeHead(status: number) {
        this.statusCode = status;
        this.headersSent = true;
      },
      write(chunk: Buffer | string) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      },
      end(body?: string) {
        if (body) chunks.push(Buffer.from(body));
        this.emit("finish");
      },
    }) as unknown as http.ServerResponse;

    await proxyTunnelHttp(manager, tunnel.id, req, res);
    expect(Buffer.concat(chunks).toString("utf8")).toContain("router-ok");

    await manager.closeAll();
    await new Promise<void>((resolve) => site.close(() => resolve()));
  });
});

describe("host create still works with overhaul settings", () => {
  it("creates a host after SOCKS5 is enabled", async () => {
    const { app } = await makeTempEnv();
    await request(app).put("/api/settings/socks5").send({ enabled: true, host: "127.0.0.1", port: 1080 });
    const created = await request(app).post("/api/hosts").send(sampleHost);
    expect(created.status).toBe(201);
  });
});
