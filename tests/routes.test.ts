import net from "node:net";
import { describe, expect, it } from "vitest";
import { DashboardStore } from "../server/src/dashboard/store.js";
import { parseHostInput, parseHostsFile } from "../server/src/hosts/schema.js";
import { ProbeService, sshBannerProbe } from "../server/src/hosts/probe.js";
import { planRoutes } from "../server/src/ssh/routes.js";
import { makeTempEnv, sampleHost } from "./helpers.js";

function listenBanner(banner: string | null): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      if (banner) socket.write(`${banner}\r\n`);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to bind test port"));
        return;
      }
      resolve({
        port: address.port,
        close: () =>
          new Promise((done, fail) => {
            for (const socket of sockets) socket.destroy();
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}

function listenSocks(targetPort: number): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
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
        pending = Buffer.alloc(0);
        dest = net.connect(targetPort, "127.0.0.1", () => {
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
            for (const socket of sockets) socket.destroy();
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}

describe("SSH route planning and Lab SOCKS5 probes", () => {
  it("normalizes legacy hosts to a Lab route and inherit override", () => {
    const parsed = parseHostInput(sampleHost);
    expect(parsed.routes.lab).toEqual({ host: "10.241.0.10", port: 22 });
    expect(parsed.routes.grokbot).toBeNull();
    expect(parsed.routeOverride).toBe("inherit");
    expect(parsed.primaryRoute).toBe("lab");
    expect(parsed.autoFailover).toBe(true);
  });

  it("still parses legacy Grok Bot reverse-forward fields without using them", () => {
    const parsed = parseHostInput({
      ...sampleHost,
      routes: {
        lab: { host: "10.241.0.10", port: 22 },
        grokbot: { host: "127.0.0.1", port: 2201 },
      },
      routeOverride: "auto",
      primaryRoute: "lab",
      autoFailover: true,
    });
    expect(parsed.routes.grokbot).toEqual({ host: "127.0.0.1", port: 2201 });
    const host = { id: "1", ...parsed };
    expect(planRoutes(host, "grokbot", { enabled: true, host: "127.0.0.1", port: 1080 }).attempts).toHaveLength(1);
    expect(planRoutes(host, "auto").attempts[0]?.endpoint).toEqual({ host: "10.241.0.10", port: 22 });
  });

  it("reads mixed legacy and routed hosts from hosts.json", () => {
    const hosts = parseHostsFile({
      hosts: [
        { id: "legacy", ...sampleHost },
        {
          id: "routed",
          ...sampleHost,
          name: "Blair",
          zerotierIp: "10.241.0.11",
          routes: { grokbot: { host: "127.0.0.1", port: 2202 } },
        },
      ],
    });
    expect(hosts[0]?.routes.lab.host).toBe("10.241.0.10");
    expect(hosts[1]?.routes.grokbot?.port).toBe(2202);
  });

  it("plans a single Lab SOCKS5 attempt to the ZeroTier SSH endpoint", () => {
    const host = { id: "1", ...parseHostInput(sampleHost) };
    const plan = planRoutes(host, "auto", { enabled: true, host: "127.0.0.1", port: 1080 });
    expect(plan.attempts).toHaveLength(1);
    expect(plan.attempts[0]?.id).toBe("lab");
    expect(plan.attempts[0]?.endpoint).toEqual({ host: "10.241.0.10", port: 22 });
    expect(plan.attempts[0]?.socks5).toEqual({ enabled: true, host: "127.0.0.1", port: 1080 });
  });

  it("plans a direct Lab attempt when SOCKS5 is turned off", () => {
    const host = {
      id: "1",
      ...parseHostInput({
        ...sampleHost,
        routes: { lab: { host: "127.0.0.1", port: 2222 } },
      }),
    };
    const plan = planRoutes(host, "lab", { enabled: false, host: "127.0.0.1", port: 1080 });
    expect(plan.attempts).toHaveLength(1);
    expect(plan.attempts[0]?.endpoint).toEqual({ host: "127.0.0.1", port: 2222 });
    expect(plan.attempts[0]?.socks5).toBeUndefined();
  });

  it("requires an SSH-2.0 banner before marking a host online", async () => {
    const silent = await listenBanner(null);
    const ssh = await listenBanner("SSH-2.0-OpenSSH_9.6");
    const silentResult = await sshBannerProbe("127.0.0.1", silent.port, 250);
    const sshResult = await sshBannerProbe("127.0.0.1", ssh.port, 250);
    await silent.close();
    await ssh.close();
    expect(silentResult.online).toBe(false);
    expect(sshResult.online).toBe(true);
  });

  it("probes through SOCKS5 and ignores a TCP-only listener", async () => {
    const silent = await listenBanner(null);
    const ssh = await listenBanner("SSH-2.0-DarkHelpDesk");
    const silentSocks = await listenSocks(silent.port);
    const sshSocks = await listenSocks(ssh.port);

    const { env } = await makeTempEnv();
    const dashboard = new DashboardStore(env.dashboardPath);
    await dashboard.load();
    await dashboard.setSocks5({ enabled: true, host: "127.0.0.1", port: silentSocks.port });

    const host = {
      id: "probe-host",
      ...parseHostInput(sampleHost),
    };
    const probes = new ProbeService(300, 60000, async () => [host], dashboard, null, async () => ({
      online: false,
      latencyMs: null,
      error: "icmp failed",
    }));
    const offline = await probes.probeHost(host);
    expect(offline.online).toBe(false);

    await dashboard.setSocks5({ enabled: true, host: "127.0.0.1", port: sshSocks.port });
    const online = await probes.probeHost(host);
    expect(online.online).toBe(true);
    expect(online.activeRouteLabel).toBe("SOCKS5");

    await silent.close();
    await ssh.close();
    await silentSocks.close();
    await sshSocks.close();
  });

  it("marks a direct host online from ICMP without opening SSH", async () => {
    const ssh = await listenBanner("SSH-2.0-OpenSSH_9.6");
    const { env } = await makeTempEnv();
    const dashboard = new DashboardStore(env.dashboardPath);
    await dashboard.load();
    await dashboard.setSocks5({ enabled: false, host: "127.0.0.1", port: 1080 });

    const host = {
      id: "direct-host",
      ...parseHostInput({
        ...sampleHost,
        routes: { lab: { host: "127.0.0.1", port: ssh.port } },
      }),
    };
    const probes = new ProbeService(300, 60000, async () => [host], dashboard);
    const status = await probes.probeHost(host);
    await ssh.close();

    expect(status.online).toBe(true);
    expect(status.activeRouteLabel).toBe("Direct");
  });
});
