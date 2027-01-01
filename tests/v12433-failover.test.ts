import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Server, utils } from "ssh2";
import { authorizedKeyLine } from "../server/src/dc2/keys.js";
import { nextHealthyPath, orderedPathTargets, pathKey } from "../server/src/dc2/paths.js";
import { sshReverseArgs, sshReverseArgsV4 } from "../server/src/dc2/watch.js";
import { DEFAULT_CONNECTIVITY } from "../server/src/dc2/settings.js";
import { DashboardStore } from "../server/src/dashboard/store.js";
import { SshGateway } from "../server/src/ssh/client.js";
import { sampleHost } from "./helpers.js";
import type { FriendHost } from "../server/src/types.js";

const host: FriendHost = {
  id: "h1",
  ...sampleHost,
  zerotierIp: "10.241.0.10",
  connectionMode: "zerotier",
  routes: { lab: { host: "10.241.0.10", port: 22 }, grokbot: null },
  routeOverride: "inherit",
  primaryRoute: "lab",
  autoFailover: true,
};

describe("v1.24.34 DDNS leg and Lab failover", () => {
  it("keeps the additional IPv4 DDNS leg opt-in", () => {
    expect(DEFAULT_CONNECTIVITY.ddnsHost).toBe("ho44746.glddns.com");
    expect(DEFAULT_CONNECTIVITY.ddnsPort).toBe(47822);
    expect(DEFAULT_CONNECTIVITY.ddnsEnabled).toBe(false);
  });

  it("keeps IPv4 and IPv6 reverse tunnels on separate ports and both live", () => {
    const v6 = sshReverseArgs({
      keyPath: "k",
      knownHostsPath: "kh",
      labIpv6Host: "2600:4040:7cd9:7100::110",
      labIpv6Port: 47822,
      sshUser: "dhd-dc2",
      reverseSshPort: 23000,
      hostSshPort: 22,
    }).join(" ");
    const v4 = sshReverseArgsV4({
      keyPath: "k",
      knownHostsPath: "kh",
      labDdnsHost: "ho44746.glddns.com",
      labDdnsPort: 47822,
      sshUser: "dhd-dc2",
      reverseSshPort: 23001,
      hostSshPort: 22,
    }).join(" ");
    expect(v6).toContain("127.0.0.1:23000:127.0.0.1:22");
    expect(v6).toContain("AddressFamily=inet6");
    expect(v4).toContain("127.0.0.1:23001:127.0.0.1:22");
    expect(v4).toContain("AddressFamily=inet");
    expect(v4).toContain("dhd-dc2@ho44746.glddns.com");
    const line = authorizedKeyLine({
      publicKeyOpenSsh: "ssh-ed25519 AAAATEST dhd-h1",
      reverseSshPort: 23000,
      ipv4ReverseSshPort: 23001,
    });
    expect(line).toContain('permitlisten="127.0.0.1:23000"');
    expect(line).toContain('permitlisten="127.0.0.1:23001"');
  });

  it("orders Lab paths and fails over to the next healthy leg", () => {
    const targets = orderedPathTargets(host, {
      reverseSshPort: 23000,
      ipv4ReverseSshPort: 23001,
      lanIp: "192.168.5.40",
      tailscaleIp: "100.64.0.8",
      zerotierIp: "10.241.0.10",
    });
    expect(targets.map((item) => item.leg)).toEqual(["lan", "tailscale", "zerotier", "ipv6-tunnel", "ipv4-tunnel"]);
    const direct = orderedPathTargets({
      ...host,
      routes: { lab: { host: "127.0.0.1", port: 22 }, grokbot: null },
    });
    expect(direct.some((item) => item.host === "127.0.0.1")).toBe(true);
    const healthy = new Set([pathKey(targets[2]!), pathKey(targets[4]!)]);
    const next = nextHealthyPath(targets, healthy, pathKey(targets[0]!));
    expect(next?.leg).toBe("zerotier");
    const afterZeroTier = nextHealthyPath(targets, new Set([pathKey(targets[4]!)]), pathKey(targets[2]!));
    expect(afterZeroTier?.leg).toBe("ipv4-tunnel");
  });

  it("reconnects over IPv4 when the IPv6 SSH path drops", async () => {
    const cleanups: Array<() => void | Promise<void>> = [];
    const hostKey = utils.generateKeyPairSync("ed25519").private;
    const userKey = utils.generateKeyPairSync("ed25519");
    const start = (label: string) =>
      new Promise<{ port: number; close: () => void }>((resolve) => {
        const clients: Array<{ end: () => void }> = [];
        const server = new Server({ hostKeys: [hostKey] }, (client) => {
          clients.push(client);
          client.on("error", () => undefined);
          client.on("authentication", (ctx) => ctx.accept());
          client.on("ready", () => {
            client.on("session", (accept) => {
              const session = accept();
              session.on("exec", (acceptExec) => {
                const stream = acceptExec();
                stream.write(label);
                stream.exit(0);
                stream.close();
              });
            });
          });
        });
        server.listen(0, "127.0.0.1", () => {
          const port = (server.address() as { port: number }).port;
          resolve({
            port,
            close: () => {
              for (const client of clients) client.end();
              server.close();
            },
          });
        });
      });
    const primary = await start("primary");
    const backup = await start("backup");
    cleanups.push(primary.close, backup.close);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dhd-failover-"));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const keyPath = path.join(dir, "id_ed25519");
    await fs.writeFile(keyPath, userKey.private);
    const dashboard = new DashboardStore(path.join(dir, "dashboard.json"));
    await dashboard.load();
    const gateway = new SshGateway(dashboard, 400, 4000, 5_000);
    gateway.setDc2Lookup(async () => ({
      reverseSshPort: primary.port,
      ipv4ReverseSshPort: backup.port,
    }));
    cleanups.push(() => gateway.closePool());
    const connectedPaths: Array<string | undefined> = [];
    gateway.setOnPath((_host, attempt) => connectedPaths.push(attempt.via));
    const friend: FriendHost = {
      ...host,
      id: "failover-host",
      sshKeyPath: keyPath,
      sshUsername: "alex",
      sshPort: primary.port,
      zerotierIp: "10.241.255.254",
      connectionMode: "ipv6",
      routes: { lab: { host: "127.0.0.1", port: primary.port }, grokbot: null },
    };
    const read = () =>
      gateway.withSsh(friend, (conn) =>
        new Promise<string>((resolve, reject) => {
          conn.exec("echo", (err, stream) => {
            if (err || !stream) {
              reject(err ?? new Error("no stream"));
              return;
            }
            let out = "";
            stream.on("data", (chunk: Buffer) => {
              out += chunk.toString("utf8");
            });
            stream.on("close", () => resolve(out));
          });
        }),
      );
    try {
      expect(await read()).toBe("primary");
      primary.close();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await read()).toBe("backup");
      expect(connectedPaths).toEqual(["ipv6-tunnel", "ipv4-tunnel"]);
    } finally {
      for (const close of cleanups.reverse()) await close();
    }
  });
});
