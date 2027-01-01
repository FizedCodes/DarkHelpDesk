import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { buildZip } from "../server/src/dc2/zip.js";
import { authorizedKeyLine, generateDc2KeyPair, looksLikeOpenSshPublicKey } from "../server/src/dc2/keys.js";
import { Dc2Registry, nextFreePort } from "../server/src/dc2/registry.js";
import { companionConfigJson } from "../server/src/dc2/bundle.js";
import { labSshdSnippet, operatorChecklist } from "../server/src/dc2/sshd.js";
import { backoffMs, emptyWatchState, knownHostsLine, sshReverseArgs, stepWatch } from "../server/src/dc2/watch.js";
import { ProbeService } from "../server/src/hosts/probe.js";
import { parseHostInput } from "../server/src/hosts/schema.js";
import { DashboardStore } from "../server/src/dashboard/store.js";
import { makeTempEnv, sampleHost } from "./helpers.js";

async function listenBanner(banner: string | null): Promise<{ port: number; close: () => Promise<void> }> {
  const server = net.createServer((socket) => {
    if (banner) socket.write(`${banner}\r\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("DC2 keys, registry, and installer helpers", () => {
  it("generates unique OpenSSH keys and restricted authorized_keys lines", async () => {
    const a = await generateDc2KeyPair("dc2-a");
    const b = await generateDc2KeyPair("dc2-b");
    expect(a.publicKeyOpenSsh).not.toBe(b.publicKeyOpenSsh);
    expect(looksLikeOpenSshPublicKey(a.publicKeyOpenSsh)).toBe(true);
    expect(a.privateKeyPem).toMatch(/BEGIN (OPENSSH PRIVATE KEY|PRIVATE KEY)/);
    const line = authorizedKeyLine({
      publicKeyOpenSsh: a.publicKeyOpenSsh,
      reverseSshPort: 23000,
      reverseWebrtcPort: 23001,
      reverseVncPort: 23002,
      comment: "dc2-a",
    });
    expect(line).toContain('permitlisten="127.0.0.1:23000"');
    expect(line).toContain("restrict,port-forwarding");
    expect(line).toContain("no-pty");
    expect(line).toContain("permitopen=");
    expect(line).not.toContain(a.privateKeyPem);
  });

  it("allocates per-host reverse ports and never reuses a key", async () => {
    const { env } = await makeTempEnv();
    const registry = new Dc2Registry(env.dc2RegistryPath, 23000);
    const first = await registry.ensureHost("host-a", "A-PC");
    const second = await registry.ensureHost("host-b", "B-PC");
    const again = await registry.ensureHost("host-a", "A-PC");
    expect(first.reverseSshPort).toBe(23000);
    expect(second.reverseSshPort).toBeGreaterThan(first.reverseVncPort);
    expect(again.publicKeyOpenSsh).toBe(first.publicKeyOpenSsh);
    expect(first.publicKeyOpenSsh).not.toBe(second.publicKeyOpenSsh);
    const keys = await registry.authorizedKeysFile();
    expect(keys).toContain("dc2-host-a");
    expect(keys).toContain("dc2-host-b");
  });

  it("builds a store zip and companion config without sharing keys", async () => {
    const zip = buildZip([
      { name: "dc2.json", data: Buffer.from("{}", "utf8") },
      { name: "README.txt", data: Buffer.from("ok", "utf8") },
    ]);
    expect(zip.subarray(0, 2).toString()).toBe("PK");
    const keys = await generateDc2KeyPair("dc2-host");
    const json = companionConfigJson(
      { id: "h1", ...sampleHost, routes: { lab: { host: sampleHost.zerotierIp, port: 22 }, grokbot: null }, routeOverride: "inherit", primaryRoute: "lab", autoFailover: true },
      {
        hostId: "h1",
        publicKeyOpenSsh: keys.publicKeyOpenSsh,
        privateKeyPem: keys.privateKeyPem,
        reverseSshPort: 23000,
        reverseWebrtcPort: 23001,
        reverseVncPort: 23002,
        provisionToken: "abc12345",
        createdAt: new Date().toISOString(),
        lastBundleAt: null,
      },
      {
        ddnsHost: "ho44746.glddns.com",
        ddnsPort: 47822,
        sshUser: "dhd-dc2",
        labHostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly000000000000 lab",
        labTailscaleHost: "lab.mouse-rudd.ts.net",
        labZeroTierIp: "10.241.0.2",
        labProbePort: 3844,
      },
    );
    expect(json).toContain("ho44746.glddns.com");
    expect(json).toContain("abc12345");
    expect(json).not.toContain("privateKeyPem");
  });

  it("documents sshd and router settings", () => {
    const snippet = labSshdSnippet({ port: 47822, sshUser: "dhd-dc2", authorizedKeysPath: "C:/ProgramData/ssh/dhd-dc2_authorized_keys" });
    expect(snippet).toContain("Port 47822");
    expect(snippet).toContain("PasswordAuthentication no");
    expect(snippet).toContain("GatewayPorts no");
    const checklist = operatorChecklist({
      ddnsHost: "ho44746.glddns.com",
      ddnsPort: 47822,
      labLanIp: "192.168.5.110",
      sshUser: "dhd-dc2",
    });
    expect(checklist.join("\n")).toContain("TCP 47822");
    expect(checklist.join("\n")).toContain("192.168.5.110");
  });

  it("skips used reverse ports", () => {
    expect(nextFreePort(23000, new Set([23000, 23001]))).toBe(23002);
  });
});

describe("DC2 watcher mesh/failover core", () => {
  it("does not open a tunnel while the mesh stays up", () => {
    let state = emptyWatchState();
    for (let i = 0; i < 4; i += 1) {
      const stepped = stepWatch(state, true);
      state = stepped.state;
      expect(stepped.decision.wantTunnel).toBe(false);
      expect(stepped.decision.tearDownTunnel).toBe(false);
    }
  });

  it("opens the tunnel only after two consecutive mesh misses", () => {
    let state = emptyWatchState();
    const first = stepWatch(state, false);
    expect(first.decision.wantTunnel).toBe(false);
    const second = stepWatch(first.state, false);
    expect(second.decision.wantTunnel).toBe(true);
  });

  it("debounces flapping before opening or dropping the tunnel", () => {
    let state = emptyWatchState();
    state = stepWatch(state, false).state;
    const recovered = stepWatch(state, true);
    expect(recovered.decision.wantTunnel).toBe(false);
    state = stepWatch(recovered.state, false).state;
    state = stepWatch(state, false).state;
    expect(state.tunnelWanted).toBe(true);
    const hold = stepWatch(state, true);
    expect(hold.decision.tearDownTunnel).toBe(false);
    expect(hold.decision.wantTunnel).toBe(true);
    const drop = stepWatch(hold.state, true);
    expect(drop.decision.tearDownTunnel).toBe(true);
    expect(drop.decision.wantTunnel).toBe(false);
  });

  it("builds pinned ssh -R arguments and backoff bounds", () => {
    const args = sshReverseArgs({
      keyPath: "C:\\ProgramData\\DarkHelpDesk-DC2\\dc2_ed25519",
      knownHostsPath: "C:\\ProgramData\\DarkHelpDesk-DC2\\known_hosts",
      ddnsHost: "ho44746.glddns.com",
      ddnsPort: 47822,
      sshUser: "dhd-dc2",
      reverseSshPort: 23000,
      friendSshPort: 22,
    });
    expect(args).toContain("-N");
    expect(args).toContain("ExitOnForwardFailure=yes");
    expect(args).toContain("ServerAliveInterval=30");
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args.join(" ")).toContain("127.0.0.1:23000:127.0.0.1:22");
    expect(knownHostsLine("ho44746.glddns.com", 47822, "ssh-ed25519 AAAATEST lab")).toBe(
      "[ho44746.glddns.com]:47822 ssh-ed25519 AAAATEST",
    );
    const delay = backoffMs(3, () => 0.5);
    expect(delay).toBeGreaterThanOrEqual(2500);
    expect(delay).toBeLessThanOrEqual(600_000);
  });
});

describe("DC2 installer and uninstaller scripts", () => {
  it("registers a visible scheduled task and does not impersonate svchost", async () => {
    const install = await fs.readFile(path.join(process.cwd(), "scripts", "dc2", "DC2-Install.ps1"), "utf8");
    const watch = await fs.readFile(path.join(process.cwd(), "scripts", "dc2", "DC2-Watch.ps1"), "utf8");
    const core = await fs.readFile(path.join(process.cwd(), "scripts", "dc2", "DC2-WatchCore.ps1"), "utf8");
    const bat = await fs.readFile(path.join(process.cwd(), "scripts", "Install-DarkHelpDesk-Companion-DC2.bat"), "utf8");
    expect(install).toContain("DarkHelpDesk Companion (DC2)");
    expect(install).toContain("OpenSSH.Client");
    expect(install).toContain("OpenSSH.Server");
    expect(install).toContain("Register-ScheduledTask");
    expect(install.toLowerCase()).not.toContain("svchost");
    expect(core).toContain("ExitOnForwardFailure=yes");
    expect(core).toContain("ServerAliveInterval=30");
    expect(watch).toContain("health check");
    expect(bat).toContain("Setup-Target-PC.ps1");
  });

  it("uninstall removes the task, keys, known_hosts, and config", async () => {
    const uninstall = await fs.readFile(path.join(process.cwd(), "scripts", "dc2", "DC2-Uninstall.ps1"), "utf8");
    expect(uninstall).toContain("Unregister-ScheduledTask");
    expect(uninstall).toContain("DarkHelpDesk Companion (DC2)");
    expect(uninstall).toContain("DarkHelpDesk-DC2");
    expect(uninstall).toContain("ZeroTier and OpenSSH server settings stay in place");
  });
});

describe("DC2 dashboard API and mesh vs DDNS probe", () => {
  it("saves DC2 settings and lists registry state", async () => {
    const { app } = await makeTempEnv();
    const saved = await request(app).put("/api/settings/dc2").send({
      ddnsHost: "ho44746.glddns.com",
      ddnsPort: 47822,
      labZeroTierIp: "10.241.0.2",
      labHostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly000000000000 lab",
    });
    expect(saved.status).toBe(200);
    expect(saved.body.dc2DdnsPort).toBe(47822);
    const listed = await request(app).get("/api/dc2");
    expect(listed.status).toBe(200);
    expect(listed.body.sshdSnippet).toContain("dhd-dc2");
    expect(listed.body.settings.labHostKey).toBeUndefined();
  });

  it("builds an installer zip from the OpenSSH scripts without a companion binary", async () => {
    const { app } = await makeTempEnv();
    const created = await request(app).post("/api/hosts").send(sampleHost);
    const id = created.body.host.id as string;
    const res = await request(app)
      .post(`/api/hosts/${id}/dc2/installer`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/zip/);
    const zip = Buffer.from(res.body);
    expect(zip.subarray(0, 2).toString()).toBe("PK");
    expect(zip.includes(Buffer.from("DC2-Watch.ps1"))).toBe(true);
    expect(zip.includes(Buffer.from("dhd-dc2.exe"))).toBe(false);
    const listed = await request(app).get("/api/hosts");
    expect(listed.body.hosts[0].dc2.provisioned).toBe(true);
    expect(listed.body.hosts[0].dc2.reverseSshPort).toBe(23000);
  });

  it("marks a host online via DDNS fallback when mesh SSH is down", async () => {
    const reverse = await listenBanner("SSH-2.0-OpenSSH_dc2");
    const { env } = await makeTempEnv();
    const dashboard = new DashboardStore(env.dashboardPath);
    await dashboard.load();
    const host = { id: "dc2-host", ...parseHostInput({ ...sampleHost, routes: { lab: { host: "10.241.0.10", port: 22 } } }) };
    const probes = new ProbeService(
      300,
      60000,
      async () => [host],
      dashboard,
      null,
      async () => ({ online: false, latencyMs: null, error: "icmp failed" }),
      async () => ({ reverseSshPort: reverse.port }),
    );
    const status = await probes.probeHost(host);
    await reverse.close();
    expect(status.online).toBe(true);
    expect(status.pathKind).toBe("ddns-fallback");
    expect(status.activeRouteLabel).toBe("DDNS fallback");
  });
});
