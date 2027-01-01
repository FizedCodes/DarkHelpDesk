import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createContext } from "../server/src/app.js";
import { DashboardStore } from "../server/src/dashboard/store.js";
import { buildZip } from "../server/src/dc2/zip.js";
import { authorizedKeyLine, generateDc2KeyPair, looksLikeOpenSshPublicKey } from "../server/src/dc2/keys.js";
import { Dc2Registry, nextFreePort } from "../server/src/dc2/registry.js";
import { companionConfigJson } from "../server/src/dc2/bundle.js";
import { labSshdSnippet, operatorChecklist } from "../server/src/dc2/sshd.js";
import { backoffMs, knownHostsLine, sshReverseArgs } from "../server/src/dc2/watch.js";
import { classifyIpv6, decideRoutes } from "../server/src/dc2/routes.js";
import { parseReconnectResult, reconnectRequestJson, reconnectWriteCommand } from "../server/src/dc2/reconnect.js";
import { appendAuthorizedKeyLine, authorizedKeyBlob, removeAuthorizedKeyLine } from "../server/src/dc2/authorized.js";
import { ProbeService } from "../server/src/hosts/probe.js";
import { parseHostInput } from "../server/src/hosts/schema.js";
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

describe("Connectivity Agent keys, registry, and installer helpers", () => {
  it("generates unique OpenSSH keys and restricted authorized_keys lines", async () => {
    const a = await generateDc2KeyPair("dhd-a");
    const b = await generateDc2KeyPair("dhd-b");
    expect(a.publicKeyOpenSsh).not.toBe(b.publicKeyOpenSsh);
    expect(looksLikeOpenSshPublicKey(a.publicKeyOpenSsh)).toBe(true);
    expect(a.privateKeyPem).toMatch(/BEGIN (OPENSSH PRIVATE KEY|PRIVATE KEY)/);
    const line = authorizedKeyLine({
      publicKeyOpenSsh: a.publicKeyOpenSsh,
      reverseSshPort: 23000,
    });
    expect(line).toBe(`restrict,port-forwarding,permitlisten="127.0.0.1:23000" ${a.publicKeyOpenSsh.trim().split(/\s+/).slice(0, 2).join(" ")}`);
    expect(line).not.toContain(a.privateKeyPem);
  });

  it("allocates per-host reverse ports and never reuses a key", async () => {
    const { env } = await makeTempEnv();
    const registry = new Dc2Registry(env.dc2RegistryPath, 23000);
    const first = await registry.ensureHost("host-a", "A-PC");
    const second = await registry.ensureHost("host-b", "B-PC");
    const again = await registry.ensureHost("host-a", "A-PC");
    expect(first.reverseSshPort).toBe(23000);
    expect(first.ipv4ReverseSshPort).toBe(23001);
    expect(second.reverseSshPort).toBe(23002);
    expect(second.ipv4ReverseSshPort).toBe(23003);
    expect(again.publicKeyOpenSsh).toBe(first.publicKeyOpenSsh);
    expect(first.publicKeyOpenSsh).not.toBe(second.publicKeyOpenSsh);
    const keys = await registry.authorizedKeysFile();
    expect(keys).toContain("dhd-host-a");
    expect(keys).toContain('permitlisten="127.0.0.1:23000"');
    expect(keys).toContain('permitlisten="127.0.0.1:23001"');
  });

  it("builds service config with IPv6 target, IPv4 DDNS, and disabled relay", async () => {
    const zip = buildZip([
      { name: "agent.json", data: Buffer.from("{}", "utf8") },
      { name: "README.txt", data: Buffer.from("ok", "utf8") },
    ]);
    expect(zip.subarray(0, 2).toString()).toBe("PK");
    const keys = await generateDc2KeyPair("dhd-host");
    const json = companionConfigJson(
      { id: "h1", ...sampleHost, routes: { lab: { host: sampleHost.zerotierIp, port: 22 }, grokbot: null }, routeOverride: "inherit", primaryRoute: "lab", autoFailover: true },
      {
        hostId: "h1",
        publicKeyOpenSsh: keys.publicKeyOpenSsh,
        privateKeyPem: keys.privateKeyPem,
        reverseSshPort: 23000,
        ipv4ReverseSshPort: 23001,
        provisionToken: "abc12345",
        createdAt: new Date().toISOString(),
        lastBundleAt: null,
        lastAgentStatus: null,
        zerotierPending: false,
      },
      {
        labIpv6Host: "2600:4040:7cd9:7100::110",
        labIpv6Port: 47822,
        sshUser: "dhd-dc2",
        labHostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly000000000000 lab",
        labTailscaleHost: "lab.mouse-rudd.ts.net",
        labZeroTierIp: "10.241.0.2",
        labProbePort: 3844,
        ddnsHost: "ho44746.glddns.com",
        ddnsPort: 47822,
        ddnsEnabled: true,
      },
    );
    expect(json).toContain("2600:4040:7cd9:7100::110");
    expect(json).toContain('"enabled": false');
    expect(json).toContain("ho44746.glddns.com");
    expect(json).toContain('"ipv4ReverseSshPort": 23001');
    expect(json).not.toContain("privateKeyPem");
  });

  it("documents existing Lab sshd and IPv6 router settings", () => {
    const snippet = labSshdSnippet({ port: 47822, sshUser: "dhd-dc2", authorizedKeysPath: "C:/ProgramData/ssh/dhd-dc2_authorized_keys" });
    expect(snippet).toContain("47822");
    expect(snippet).toContain("GatewayPorts no");
    const checklist = operatorChecklist({
      labIpv6Host: "2600:4040:7cd9:7100::110",
      labIpv6Port: 47822,
      sshUser: "dhd-dc2",
    });
    expect(checklist.join("\n")).toContain("TCP 47822");
    expect(checklist.join("\n")).toContain("ho44746.glddns.com");
    expect(checklist.join("\n")).toContain("192.168.5.110");
  });

  it("skips used reverse ports and appends an authorized_keys line once", async () => {
    expect(nextFreePort(23000, new Set([23000, 23001]))).toBe(23002);
    const { dir } = await makeTempEnv();
    const file = path.join(dir, "authorized_keys");
    const line = 'restrict,port-forwarding,permitlisten="127.0.0.1:23000" ssh-ed25519 AAAATEST dhd-a';
    expect(await appendAuthorizedKeyLine(file, line)).toBe("appended");
    expect(await appendAuthorizedKeyLine(file, line)).toBe("exists");
  });

  it("appends a second ed25519 host and removes only that host's line", async () => {
    const { dir } = await makeTempEnv();
    const file = path.join(dir, "authorized_keys");
    const hostA = 'restrict,port-forwarding,permitlisten="127.0.0.1:23000" ssh-ed25519 AAAABLOBHOSTA dhd-a';
    const hostB = 'restrict,port-forwarding,permitlisten="127.0.0.1:23001" ssh-ed25519 AAAABLOBHOSTB dhd-b';
    await fs.writeFile(file, `${hostA}\n`, "utf8");
    expect(authorizedKeyBlob(hostA)).toBe("AAAABLOBHOSTA");
    expect(authorizedKeyBlob(hostB)).toBe("AAAABLOBHOSTB");
    expect(await appendAuthorizedKeyLine(file, hostB)).toBe("appended");
    expect(await appendAuthorizedKeyLine(file, hostB)).toBe("exists");
    await fs.appendFile(file, hostB + "\n");
    expect(await appendAuthorizedKeyLine(file, hostB)).toBe("appended");
    const afterAdd = await fs.readFile(file, "utf8");
    expect(afterAdd).toContain("AAAABLOBHOSTA");
    expect(afterAdd).toContain("AAAABLOBHOSTB");
    expect(await removeAuthorizedKeyLine(file, hostB)).toBe("removed");
    const afterDelete = await fs.readFile(file, "utf8");
    expect(afterDelete).toContain("AAAABLOBHOSTA");
    expect(afterDelete).not.toContain("AAAABLOBHOSTB");
    expect(afterDelete.trim().split(/\n/)).toHaveLength(1);
  });
});

describe("Connectivity route state machine", () => {
  it("keeps mesh and IPv6 live in parallel", () => {
    const both = decideRoutes(true, "up");
    expect(both.sessionPath).toBe("mesh");
    expect(both.livePaths).toBe(2);
    expect(both.wantIpv6Tunnel).toBe(true);
  });

  it("uses the IPv6 tunnel when mesh is down", () => {
    const ipv6 = decideRoutes(false, "up");
    expect(ipv6.sessionPath).toBe("ipv6");
    expect(ipv6.livePaths).toBe(1);
  });

  it("reports none when both paths are down", () => {
    const none = decideRoutes(false, "down");
    expect(none.sessionPath).toBe("none");
    expect(none.livePaths).toBe(0);
  });

  it("reports IPv6 unavailable without wanting a tunnel", () => {
    const no6 = decideRoutes(true, "unavailable");
    expect(no6.ipv6Tunnel).toBe("unavailable");
    expect(no6.wantIpv6Tunnel).toBe(false);
    expect(classifyIpv6(false, true)).toBe("unavailable");
  });

  it("builds pinned IPv6 ssh -R arguments and backoff bounds", () => {
    const args = sshReverseArgs({
      keyPath: "C:\\ProgramData\\DarkHelpDesk\\ConnectivityAgent\\host_ed25519",
      knownHostsPath: "C:\\ProgramData\\DarkHelpDesk\\ConnectivityAgent\\known_hosts",
      labIpv6Host: "2600:4040:7cd9:7100::110",
      labIpv6Port: 47822,
      sshUser: "dhd-dc2",
      reverseSshPort: 23000,
      hostSshPort: 22,
    });
    expect(args).toContain("-N");
    expect(args).toContain("ExitOnForwardFailure=yes");
    expect(args).toContain("ServerAliveInterval=30");
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args).toContain("AddressFamily=inet6");
    expect(args.join(" ")).toContain("127.0.0.1:23000:127.0.0.1:22");
    expect(args.join(" ")).toContain("dhd-dc2@[2600:4040:7cd9:7100::110]");
    expect(knownHostsLine("2600:4040:7cd9:7100::110", 47822, "ssh-ed25519 AAAATEST lab")).toBe(
      "[2600:4040:7cd9:7100::110]:47822 ssh-ed25519 AAAATEST",
    );
    const delay = backoffMs(3, () => 0.5);
    expect(delay).toBeGreaterThanOrEqual(2500);
    expect(delay).toBeLessThanOrEqual(600_000);
  });
});

describe("Reconnect mesh command path", () => {
  it("builds a request the agent can consume and parses the matching result", () => {
    const json = reconnectRequestJson("req-1");
    expect(json).toContain("req-1");
    expect(json).toContain("zerotier");
    expect(json).toContain("tailscale");
    const command = reconnectWriteCommand(json);
    expect(command).toContain("reconnect.request");
    expect(command).toContain("ConnectivityAgent");
    expect(parseReconnectResult("", "req-1")).toBeNull();
    expect(parseReconnectResult(JSON.stringify({ id: "other", ok: true, restarted: [] }), "req-1")).toBeNull();
    const parsed = parseReconnectResult(JSON.stringify({ id: "req-1", ok: true, restarted: ["ZeroTierOneService"] }), "req-1");
    expect(parsed?.ok).toBe(true);
    expect(parsed?.restarted).toEqual(["ZeroTierOneService"]);
  });

  it("exposes a confirm-gated reconnect endpoint", async () => {
    const { app } = await makeTempEnv();
    const created = await request(app).post("/api/hosts").send(sampleHost);
    const id = created.body.host.id as string;
    const missing = await request(app).post(`/api/hosts/${id}/connectivity/reconnect-mesh`);
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatch(/not provisioned/);
  });
});

describe("Connectivity Agent installer scripts", () => {
  it("installs a real Windows service and does not impersonate svchost", async () => {
    const install = await fs.readFile(path.join(process.cwd(), "scripts", "connectivity", "Install-Agent.ps1"), "utf8");
    expect(install).toContain("DHD Connectivity Agent");
    expect(install).toContain("DHDConnectivityAgent");
    expect(install).toContain("OpenSSH.Client");
    expect(install).toContain("OpenSSH.Server");
    expect(install).toContain("New-Service");
    expect(install).toContain("LocalSystem");
    expect(install).toContain("restart/1000/restart/1000/restart/5000");
    expect(install).toContain("reset= 86400");
    expect(install).toContain("sc.exe failure sshd");
    expect(install.toLowerCase()).not.toContain("svchost");
    expect(install).toContain("Register-ScheduledTask");
    expect(install).toContain("DHD Connectivity Agent Watchdog");
    expect(install).not.toContain("ZeroTierOneService\") { Set-Service");
    expect(install).toContain("Checking existing routes to Lab...");
    expect(install).toContain("[1] ZeroTier");
    expect(install).toContain("[2] Tailscale");
  });

  it("uninstall stops the service and removes files and keys", async () => {
    const uninstall = await fs.readFile(path.join(process.cwd(), "scripts", "connectivity", "Uninstall-Agent.ps1"), "utf8");
    expect(uninstall).toContain("DHDConnectivityAgent");
    expect(uninstall).toContain("sc.exe delete");
    expect(uninstall).toContain("ConnectivityAgent");
    expect(uninstall).toContain("ZeroTier, Tailscale, and OpenSSH server settings stay in place");
    expect(uninstall).toContain("DHD Connectivity Agent Watchdog");
  });
});

describe("Connectivity settings stay out of dashboard.json", () => {
  it("does not rewrite an existing dashboard.json that has no dc2 keys", async () => {
    const { env } = await makeTempEnv();
    const original = `${JSON.stringify(
      {
        sshRoute: "auto",
        socks5Enabled: false,
        socks5Host: "127.0.0.1",
        socks5Port: 1080,
        zerotierNetworkId: "",
        zerotierApiToken: "",
        relayMode: "off",
        silentMode: true,
      },
      null,
      2,
    )}\n`;
    await fs.writeFile(env.dashboardPath, original, "utf8");
    const before = crypto.createHash("sha256").update(await fs.readFile(env.dashboardPath)).digest("hex");
    const store = new DashboardStore(env.dashboardPath);
    await store.load();
    await createContext(env);
    const afterBytes = await fs.readFile(env.dashboardPath);
    const after = crypto.createHash("sha256").update(afterBytes).digest("hex");
    expect(after).toBe(before);
    expect(afterBytes.toString("utf8")).toBe(original);
    expect(afterBytes.toString("utf8")).not.toContain("dc2LabIpv6Host");
    expect(afterBytes.toString("utf8")).not.toContain("dc2");
  });
});

describe("Connectivity dashboard API and mesh vs IPv6 probe", () => {
  it("saves IPv6 settings and lists registry state", async () => {
    const { app, env } = await makeTempEnv();
    const dashboardBefore = await fs.readFile(env.dashboardPath);
    const saved = await request(app).put("/api/settings/dc2").send({
      labIpv6Host: "2600:4040:7cd9:7100::110",
      labIpv6Port: 47822,
      labZeroTierIp: "10.241.0.2",
      labHostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly000000000000 lab",
    });
    expect(saved.status).toBe(200);
    expect(saved.body.dc2LabIpv6Port).toBe(47822);
    expect(await fs.readFile(env.dashboardPath)).toEqual(dashboardBefore);
    const connectivity = JSON.parse(await fs.readFile(env.connectivityPath, "utf8")) as { labIpv6Port: number };
    expect(connectivity.labIpv6Port).toBe(47822);
    const listed = await request(app).get("/api/dc2");
    expect(listed.status).toBe(200);
    expect(listed.body.sshdSnippet).toContain("dhd-dc2");
    expect(listed.body.settings.labHostKey).toBeUndefined();
    expect(JSON.stringify(listed.body)).toContain("ho44746.glddns.com");
  });

  it("builds a single self-contained installer bat that includes the service binary", async () => {
    const { app, env } = await makeTempEnv();
    await fs.mkdir(env.dc2ToolsDir, { recursive: true });
    await fs.writeFile(path.join(env.dc2ToolsDir, "dhd-connectivity-agent.exe"), Buffer.from("MZ-fake"));
    const created = await request(app).post("/api/hosts").send(sampleHost);
    const id = created.body.host.id as string;
    await request(app).put("/api/settings/dc2").send({
      labHostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly000000000000 lab",
    });
    const res = await request(app)
      .post("/api/connectivity/installer")
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toContain("Install-DHD-Connectivity-Agent.bat");
    const bat = Buffer.from(res.body).toString("utf8");
    expect(bat).toContain("@echo off");
    expect(bat).toContain("::DHD-PAYLOAD-BEGIN");
    expect(bat).toContain("Start-Process");
    const listed = await request(app).get("/api/hosts");
    expect(listed.body.hosts[0].dc2.provisioned).toBe(false);
    expect(listed.body.hosts[0].hostname).toBe(sampleHost.hostname);
  });

  it("marks a host online via the IPv6 tunnel when mesh SSH is down", async () => {
    const reverse = await listenBanner("SSH-2.0-OpenSSH_ipv6");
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
    expect(status.pathKind).toBe("ipv6-tunnel");
    expect(status.activeRouteLabel).toBe("IPv6 tunnel");
  });
});
