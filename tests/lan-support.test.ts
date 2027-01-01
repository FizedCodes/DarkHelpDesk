import net from "node:net";
import os from "node:os";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { LanExpiryBadge } from "../client/src/components/LanExpiryBadge.js";
import { LAN_SCAN_STAGES } from "../client/src/components/StageLoader.js";
import { lanExpiryBadge, lanExpiryRemainingDays } from "../client/src/lanExpiry.js";
import { lanHostInput } from "../client/src/lanHost.js";
import type { FriendHost } from "../client/src/types.js";
import { noteLanConnection, lanLastSeenScript } from "../server/src/lanExpiry.js";
import {
  detectLabLanIp,
  discoverLan,
  isExcludedInterfaceName,
  isExcludedLanAddress,
  isPrivateLanIp,
  isTailscaleIp,
  isZeroTierIp,
  parseArpTable,
  parseNbtstat,
  probeTcpPort,
  selectLanInterfaces,
  sweepSubnet,
} from "../server/src/lanDiscovery.js";
import { parseHostInput } from "../server/src/hosts/schema.js";
import { HostStore } from "../server/src/hosts/store.js";
import {
  buildOnboardApplyScript,
  parseOnboardInventory,
  parseOnboardTarget,
} from "../server/src/pendingOnboard.js";
import {
  dedupeAuthorizedKeys,
  escapeBatEcho,
  generateHeadlessBat,
  generateSetupBat,
  lanExpiryWatcherSource,
  normalizePublicKeyLine,
  PLACEHOLDER_PUBLIC_KEY,
  zerotierPeerBlockRange,
} from "../server/src/setupScript.js";
import {
  buildUninstallScript,
  parseUninstallOutput,
  runUninstallSupport,
  silentUninstallCommand,
} from "../server/src/uninstallSupport.js";
import { decodeRemotePowerShell } from "../server/src/ssh/client.js";
import { makeTempEnv, sampleHost } from "./helpers.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function iface(address: string, name = "Ethernet"): os.NetworkInterfaceInfo {
  return {
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "aa:bb:cc:dd:ee:ff",
    internal: false,
    cidr: `${address}/24`,
  } as os.NetworkInterfaceInfo;
}

const ARP_FIXTURE = `
Interface: 192.168.1.20 --- 0x4
  192.168.1.50          aa-bb-cc-dd-ee-01     dynamic
  192.168.1.40          aa-bb-cc-dd-ee-02     dynamic
  192.168.1.255         ff-ff-ff-ff-ff-ff     static
  10.241.1.9            aa-bb-cc-dd-ee-04     dynamic
  100.88.1.4            aa-bb-cc-dd-ee-05     dynamic
  169.254.8.9           aa-bb-cc-dd-ee-06     dynamic
  127.0.0.1             00-00-00-00-00-00     static
192.168.1.77 dev eth0 lladdr 11:22:33:44:55:66 REACHABLE
192.168.2.9 dev eth0 lladdr 11:22:33:44:55:67 REACHABLE
? (192.168.1.79) at 11:22:33:44:55:77 [ether] on eth0
? (192.168.1.80) at <incomplete> on eth0
`;

describe("LAN discovery filtering and ARP parsing", () => {
  it("drops loopback, link-local, Tailscale, ZeroTier, and virtual interface names", () => {
    expect(isExcludedLanAddress("127.0.0.1")).toBe(true);
    expect(isExcludedLanAddress("169.254.12.4")).toBe(true);
    expect(isTailscaleIp("100.64.0.1")).toBe(true);
    expect(isTailscaleIp("100.127.255.255")).toBe(true);
    expect(isTailscaleIp("100.128.0.1")).toBe(false);
    expect(isZeroTierIp("10.241.72.5")).toBe(true);
    expect(isZeroTierIp("10.240.1.1")).toBe(false);
    expect(isPrivateLanIp("192.168.1.20")).toBe(true);
    expect(isPrivateLanIp("10.241.1.1")).toBe(false);
    expect(isPrivateLanIp("100.64.0.8")).toBe(false);
    expect(isExcludedInterfaceName("Tailscale")).toBe(true);
    expect(isExcludedInterfaceName("ZeroTier One")).toBe(true);
    expect(isExcludedInterfaceName("vEthernet (WSL)")).toBe(true);
    expect(isExcludedInterfaceName("Ethernet")).toBe(false);

    const selected = selectLanInterfaces({
      Ethernet: [iface("192.168.1.20")],
      Tailscale: [iface("100.64.0.5", "Tailscale")],
      "ZeroTier One": [iface("10.241.72.4", "ZeroTier One")],
      "vEthernet (WSL)": [iface("192.168.48.1", "vEthernet (WSL)")],
      Loopback: [{ ...iface("127.0.0.1"), internal: true }],
      "Link Local": [iface("169.254.1.8", "Link Local")],
    });
    expect(selected.map((item) => item.name)).toEqual(["Ethernet"]);
    expect(detectLabLanIp({ Ethernet: [iface("192.168.1.20")], Tailscale: [iface("100.64.0.5")] })).toBe("192.168.1.20");
  });

  it("parses Windows arp, ip neigh, and arp -an rows", () => {
    const entries = parseArpTable(ARP_FIXTURE);
    const ips = entries.map((entry) => entry.ip);
    expect(ips).toContain("192.168.1.50");
    expect(ips).toContain("192.168.1.77");
    expect(ips).toContain("192.168.1.79");
    expect(ips).toContain("192.168.1.80");
    expect(ips).not.toContain("10.241.1.9");
    expect(ips).not.toContain("100.88.1.4");
    expect(ips).not.toContain("169.254.8.9");
    expect(ips).not.toContain("127.0.0.1");
    expect(ips).not.toContain("192.168.1.255");
    expect(entries.find((entry) => entry.ip === "192.168.1.50")?.mac).toBe("aa:bb:cc:dd:ee:01");
    expect(parseNbtstat("  MEDIA-PC       <00>  UNIQUE      Registered")).toBe("MEDIA-PC");
  });

  it("probes TCP 22 with a short timeout and sorts SSH-ready hosts first", async () => {
    const server = await new Promise<net.Server>((resolve, reject) => {
      const listener = net.createServer();
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", () => resolve(listener));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    expect(await probeTcpPort("127.0.0.1", address.port, 350)).toBe(true);
    expect(await probeTcpPort("127.0.0.1", 1, 80)).toBe(false);
    server.close();

    const fleet = [
      {
        id: "existing",
        ...parseHostInput({ ...sampleHost, name: "Desk", hostname: "DESK-PC", zerotierIp: "192.168.1.40", connectionMode: "lan" }),
      },
    ];
    const result = await discoverLan(fleet as never, {
      enableSweep: true,
      deadlineMs: 1500,
      networkInterfaces: () => ({ Ethernet: [iface("192.168.1.20")], Tailscale: [iface("100.64.0.2")] }),
      readArp: async () => ARP_FIXTURE,
      probePort: async (ip) => ip === "192.168.1.50",
      resolveHostname: async (ip) => (ip === "192.168.1.50" ? "MEDIA-PC" : null),
      ping: async (ip) => ip === "192.168.1.60",
    });
    expect(result.interfaces.map((item) => item.address)).toEqual(["192.168.1.20"]);
    expect(result.labLanIp).toBe("192.168.1.20");
    expect(result.devices[0]).toMatchObject({ ip: "192.168.1.50", sshOpen: true, hostname: "MEDIA-PC", alreadyInFleet: false });
    expect(result.devices.find((device) => device.ip === "192.168.1.40")).toMatchObject({ alreadyInFleet: true, existingHostId: "existing" });
    expect(result.devices.some((device) => device.ip === "192.168.1.60")).toBe(true);
    expect(result.devices.some((device) => device.ip.startsWith("100.") || device.ip.startsWith("10.241."))).toBe(false);
    expect(result.devices.findIndex((device) => device.sshOpen)).toBe(0);
  });

  it("stops a subnet sweep when the budget expires", async () => {
    const started = Date.now();
    const live = await sweepSubnet(["192.168.1.5", "192.168.1.6"], 120, () => new Promise((resolve) => setTimeout(() => resolve(false), 400)));
    expect(live).toEqual([]);
    expect(Date.now() - started).toBeLessThan(700);
  });
});

describe("3-mode setup script", () => {
  const script = generateSetupBat({
    labLanIp: "192.168.1.20",
    labZeroTierIp: "10.241.72.5",
    zerotierNetworkId: "2873fd00f2a7b6d9",
    publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDarkTechLabPublicKeyPlaceholder",
  });
  const text = script.replace(/\r\n/g, "\n");
  const lan = text.slice(text.indexOf(":ModeLan"), text.indexOf(":ModeZT"));
  const zt = text.slice(text.indexOf(":ModeZT"), text.indexOf(":ModeTS"));
  const tailscale = text.slice(text.indexOf(":ModeTS"), text.indexOf(":Finish"));

  it("includes all three modes, public-key-only SSH, and a 10 second close", () => {
    expect(text).toContain("[1] Local Network (LAN) - 30-Day Auto-Expiry (Software KVM)");
    expect(text).toContain("[2] ZeroTier (Remote Support - Isolated)");
    expect(text).not.toContain("—");
    expect(text).toContain("[3] Tailscale (Personal / Trusted)");
    expect(text).toContain("PasswordAuthentication no");
    expect(text).toContain("PubkeyAuthentication yes");
    expect(text).toContain("timeout /t 10");
    expect(text.trimEnd().endsWith("exit")).toBe(true);
    expect(text).not.toMatch(/uninstall/i);
    expect(text).not.toContain("[4]");
    expect(normalizePublicKeyLine("ssh-ed25519 AAAA comment")).toContain("darktech-lab-key");
  });

  it("keeps the 30-day expiry watcher inside LAN mode only", () => {
    expect(lanExpiryWatcherSource()).toContain("FromDays(30)");
    expect(lanExpiryWatcherSource()).toContain("administrators_authorized_keys");
    expect(lanExpiryWatcherSource()).toContain(".ssh\\authorized_keys");
    expect(lanExpiryWatcherSource()).toContain("DarkTech-SSH-LAN");
    expect(lanExpiryWatcherSource()).toContain("DarkTech-LAN-Expiry");
    expect(lan).toContain("check-expiry.ps1");
    expect(lan).toContain("lan-last-seen.txt");
    expect(lan).toContain(`echo ${escapeBatEcho("if ($age -ge [timespan]::FromDays(30)) {")}`);
    expect(lan).toContain("remoteip=%LAB_LAN_IP%/32");
    expect(text).toContain("icacls 'C:\\ProgramData\\ssh\\administrators_authorized_keys' /grant 'SYSTEM:(F)'");
    expect(text).toContain("icacls 'C:\\ProgramData\\ssh\\administrators_authorized_keys' /grant 'Administrators:(F)'");
    expect(zt).not.toContain("check-expiry");
    expect(zt).not.toContain("FromDays");
    expect(text).toContain("2873fd00f2a7b6d9");
    expect(zt).toContain("join %ZT_NETWORK_ID%");
    expect(zt).toContain("DarkTech-SSH-ZT");
    expect(zt).toContain("DarkTech-SSH-ZT-BlockPeers");
    expect(text).toContain(zerotierPeerBlockRange("10.241.72.5"));
    expect(tailscale).not.toContain("check-expiry");
    expect(tailscale).not.toContain("lan-last-seen");
    expect(tailscale).toContain("100.64.0.0/10");
    expect(tailscale).toContain("DarkTech-SSH-TS");
    const echoed = lan
      .split("\n")
      .filter((line) => line.startsWith("echo ") || line === "echo.")
      .map((line) => (line === "echo." ? "" : line.slice(5).replace(/\^(.)/g, "$1")))
      .join("\n");
    expect(echoed).toContain("FromDays(30)");
    expect(echoed).toContain("Remove-Item -LiteralPath 'C:\\ProgramData\\DarkTech'");
  });
});

describe("LAN sliding expiry", () => {
  const now = new Date("2026-12-28T00:00:00.000Z");

  it("counts remaining days and hides the badge unless the host is LAN", () => {
    expect(lanExpiryRemainingDays("2026-12-28T00:00:00.000Z", 30, now)).toBe(30);
    expect(lanExpiryRemainingDays("2026-12-23T00:00:00.000Z", 30, now)).toBe(25);
    expect(lanExpiryRemainingDays("2026-12-23T00:00:00.001Z", 30, now)).toBe(26);
    expect(lanExpiryRemainingDays("2026-11-28T00:00:00.000Z", 30, now)).toBe(0);
    expect(lanExpiryBadge({ connectionMode: "lan", lastConnectedAt: "2026-12-24T00:00:00.000Z", lanExpiryDays: 30 }, now)).toEqual({
      label: "LAN · Expires in 26d",
      tone: "ok",
    });
    expect(lanExpiryBadge({ connectionMode: "lan", lastConnectedAt: "2026-12-03T00:00:00.000Z", lanExpiryDays: 30 }, now)).toEqual({
      label: "LAN · Expires in 5d",
      tone: "amber",
    });
    expect(lanExpiryBadge({ connectionMode: "lan", lastConnectedAt: "2026-11-01T00:00:00.000Z", lanExpiryDays: 30 }, now)).toEqual({
      label: "LAN · Expired",
      tone: "red",
    });
    expect(lanExpiryBadge({ connectionMode: "zerotier", lastConnectedAt: "2026-11-01T00:00:00.000Z" }, now)).toBeNull();
    expect(lanExpiryBadge({ connectionMode: "tailscale", lastConnectedAt: "2026-11-01T00:00:00.000Z" }, now)).toBeNull();
    expect(lanExpiryBadge({}, now)).toBeNull();
  });

  it("renders the LAN badge and omits it for ZeroTier and Tailscale", () => {
    const lanHost = { id: "1", connectionMode: "lan", lastConnectedAt: "2026-12-24T00:00:00.000Z", lanExpiryDays: 30 } as FriendHost;
    const ztHost = { id: "2", connectionMode: "zerotier", lastConnectedAt: "2026-11-01T00:00:00.000Z" } as FriendHost;
    const tsHost = { id: "3", connectionMode: "tailscale" } as FriendHost;
    expect(renderToStaticMarkup(createElement(LanExpiryBadge, { host: lanHost, now }))).toContain("LAN · Expires in");
    expect(renderToStaticMarkup(createElement(LanExpiryBadge, { host: ztHost, now }))).toBe("");
    expect(renderToStaticMarkup(createElement(LanExpiryBadge, { host: tsHost, now }))).toBe("");
  });

  it("touches the remote stamp and the saved host when a LAN session opens", async () => {
    const calls: string[] = [];
    const saved: string[] = [];
    await noteLanConnection(
      { id: "lan", connectionMode: "zerotier" } as FriendHost,
      {} as never,
      { touchLastConnected: async () => saved.push("nope") },
      async () => {
        calls.push("exec");
      },
    );
    expect(calls).toEqual([]);
    expect(saved).toEqual([]);

    await noteLanConnection(
      { id: "lan", connectionMode: "lan" } as FriendHost,
      {} as never,
      { touchLastConnected: async (_id: string, iso: string) => saved.push(iso) },
      async (_conn, command) => {
        calls.push(command.command);
        expect(command.command).toContain("-EncodedCommand");
        expect(decodeRemotePowerShell(command)).toContain("lan-last-seen");
      },
    );
    expect(calls[0]).toContain("-EncodedCommand");
    expect(calls[0]).toContain("-NonInteractive");
    expect(saved).toHaveLength(1);
    expect(lanLastSeenScript(saved[0] ?? "")).toContain(saved[0] ?? "missing");
    expect(lanLastSeenScript("2026-12-28T00:00:00.000Z")).toContain("C:\\ProgramData\\DarkTech\\lan-last-seen.txt");
  });
});

describe("dashboard revoke support", () => {
  it("builds a silent cleanup script and reports an offline fallback", async () => {
    const script = buildUninstallScript("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDarkTechLabPublicKeyPlaceholder darktech-lab-key");
    expect(script).toContain("administrators_authorized_keys");
    expect(script).toContain("authorized_keys");
    expect(script).toContain("DarkTech-SSH-");
    expect(script).toContain("DarkTech-LAN-Expiry");
    expect(script).toContain("C:\\ProgramData\\DarkTech");
    expect(script).toContain("DarkHelpDesk-*");
    expect(script).not.toMatch(/Remove-WindowsCapability|winget uninstall|sc delete sshd/i);
    const command = silentUninstallCommand(script);
    expect(command.command).toContain("-EncodedCommand");
    expect(command.command).not.toContain("Start-Process");
    const parsed = parseUninstallOutput("STEP key done\nSTEP firewall ok\nSTEP task ok\nSTEP temp ok\n");
    expect(parsed.every((step) => step.ok)).toBe(true);

    const removed: string[] = [];
    const offline = await runUninstallSupport({
      mode: "remote-and-remove",
      host: { id: "pc", name: "Media" },
      publicKey: "ssh-ed25519 AAAA darktech-lab-key",
      removeHost: async (id) => {
        removed.push(id);
      },
      runRemote: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    });
    expect(offline.ok).toBe(false);
    expect(offline.canRemoveOnly).toBe(true);
    expect(offline.removed).toBe(false);
    expect(offline.error).toMatch(/SSH unreachable/);
    expect(removed).toEqual([]);

    const local = await runUninstallSupport({
      mode: "remove-only",
      host: { id: "pc", name: "Media" },
      publicKey: "ssh-ed25519 AAAA darktech-lab-key",
      removeHost: async (id) => {
        removed.push(id);
      },
    });
    expect(local.removed).toBe(true);
    expect(removed).toEqual(["pc"]);
  });

  it("serves discovery, the setup script, and uninstall over HTTP", async () => {
    const { ctx, app } = await makeTempEnv();
    ctx.discoverLan = async () => ({
      interfaces: [{ name: "Ethernet", address: "192.168.1.20", netmask: "255.255.255.0", cidr: 24 }],
      labLanIp: "192.168.1.20",
      timedOut: false,
      devices: [
        { ip: "192.168.1.50", mac: "aa:bb:cc:dd:ee:01", hostname: "MEDIA-PC", sshOpen: true, alreadyInFleet: false, existingHostId: null },
        { ip: "192.168.1.40", mac: null, hostname: null, sshOpen: false, alreadyInFleet: false, existingHostId: null },
      ],
    });
    const discovered = await request(app).post("/api/hosts/discover-lan").send({});
    expect(discovered.status).toBe(200);
    expect(discovered.body.devices[0].sshOpen).toBe(true);
    const discoveredGet = await request(app).get("/api/lan/discover");
    expect(discoveredGet.status).toBe(200);

    const preview = await request(app).get("/api/setup-script").query({ labLanIp: "192.168.1.20", zerotierNetworkId: "2873fd00f2a7b6d9" });
    expect(preview.status).toBe(200);
    expect(preview.body.filename).toBe("DarkTech-Support-Setup.bat");
    expect(preview.body.script).toContain("PasswordAuthentication no");
    expect(preview.body.script).not.toMatch(/uninstall/i);

    const created = await request(app)
      .post("/api/hosts")
      .send({ ...sampleHost, name: "Media", hostname: "MEDIA-PC", zerotierIp: "192.168.1.50", connectionMode: "lan", sshKeyPath: "C:\\missing\\key" });
    expect(created.status).toBe(201);
    expect(created.body.host.connectionMode).toBe("lan");
    expect(created.body.host.lanExpiryDays).toBe(30);
    const id = created.body.host.id as string;
    await ctx.hosts.touchLastConnected(id, "2026-12-20T00:00:00.000Z");
    expect((await ctx.hosts.get(id))?.lastConnectedAt).toBe("2026-12-20T00:00:00.000Z");

    const offline = await request(app).post(`/api/hosts/${id}/uninstall-support`).send({ mode: "remote-and-remove" });
    expect(offline.status).toBe(502);
    expect(offline.body.canRemoveOnly).toBe(true);
    expect(offline.body.removed).toBe(false);
    expect(await ctx.hosts.get(id)).toBeTruthy();

    const removed = await request(app).post(`/api/hosts/${id}/uninstall-support`).send({ mode: "remove-only" });
    expect(removed.status).toBe(200);
    expect(removed.body.removed).toBe(true);
    expect(await ctx.hosts.get(id)).toBeUndefined();
  });
});

describe("fleet wiring", () => {
  it("adds LAN hosts directly and shows scan, setup, and revoke actions", async () => {
    const input = lanHostInput(
      { ip: "192.168.1.50", mac: "aa:bb:cc:dd:ee:01", hostname: "MEDIA-PC.lan", sshOpen: true, alreadyInFleet: false, existingHostId: null },
      "alex",
      "C:\\Lab\\keys\\darktech_ed25519",
      new Date("2026-12-28T00:00:00.000Z"),
    );
    expect(input).toMatchObject({
      connectionMode: "lan",
      zerotierIp: "192.168.1.50",
      sshUsername: "alex",
      lanExpiryDays: 30,
      lastConnectedAt: "2026-12-28T00:00:00.000Z",
      routes: { lab: { host: "192.168.1.50", port: 22 } },
    });
    expect(parseHostInput(input).connectionMode).toBe("lan");

    const fleet = await readFile(path.join(root, "client/src/pages/FleetPage.tsx"), "utf8");
    const mobile = await readFile(path.join(root, "client/src/components/mobile/MobileFleetScreen.tsx"), "utf8");
    const panel = await readFile(path.join(root, "client/src/components/LanDiscoveryPanel.tsx"), "utf8");
    for (const source of [fleet, mobile, panel]) {
      expect(source).not.toContain("friend PC");
    }
    expect(fleet).toContain("Scan LAN");
    expect(fleet).toContain("Setup Script (.bat)");
    expect(fleet).toContain("Headless Onboard");
    expect(fleet).toContain("Revoke / Uninstall");
    expect(fleet).toContain("LAN_SCAN_STAGES");
    expect(mobile).toContain("Scan LAN");
    expect(mobile).toContain("Setup Script (.bat)");
    expect(mobile).toContain("Headless Onboard");
    expect(mobile).toContain("Revoke / Uninstall");
    expect(panel).toContain("Add as LAN Host");
    expect(panel).toContain("Headless Setup");
    expect(panel).toContain("SSH Ready");
    expect(panel).toContain("No SSH");
    expect(panel).toContain("In Fleet");
    expect(LAN_SCAN_STAGES).toEqual(["Detecting local subnet", "Sweeping ARP & hosts", "Probing SSH port 22", "Matching fleet"]);
  });

  it("still rejects a LAN address when the host is ZeroTier", () => {
    expect(() => parseHostInput({ ...sampleHost, zerotierIp: "192.168.1.10" })).toThrow();
  });

  it("dedupes an older comment by the key blob and keeps one canonical line", () => {
    const blob = "AAAAC3NzaC1lZDI1NTE5AAAAIDarkTechLabPublicKeyPlaceholder";
    const kept = dedupeAuthorizedKeys(
      [
        "ssh-ed25519 AAAAotherkey other-admin",
        `ssh-ed25519 ${blob} darktech-zerotier-support`,
        PLACEHOLDER_PUBLIC_KEY,
      ],
      PLACEHOLDER_PUBLIC_KEY,
    );
    expect(kept).toEqual(["ssh-ed25519 AAAAotherkey other-admin", PLACEHOLDER_PUBLIC_KEY]);
    expect(kept.filter((line) => line.includes(blob))).toHaveLength(1);
    const script = generateSetupBat({
      labLanIp: "192.168.1.20",
      labZeroTierIp: "10.241.72.5",
      zerotierNetworkId: "2873fd00f2a7b6d9",
      publicKey: PLACEHOLDER_PUBLIC_KEY,
    });
    expect(script).toContain("-split");
    expect(script).toContain("$blob");
    expect(script).toContain("darktech-lab-key");
    expect(buildUninstallScript(PLACEHOLDER_PUBLIC_KEY)).toContain(blob);
    expect(lanExpiryWatcherSource(PLACEHOLDER_PUBLIC_KEY)).toContain(blob);
    expect(lanExpiryWatcherSource()).not.toContain("-notlike '**'");
  });

  it("preflights installed software and skips reinstall when it is already present", () => {
    const text = generateSetupBat({
      labLanIp: "192.168.1.20",
      labZeroTierIp: "10.241.72.5",
      zerotierNetworkId: "2873fd00f2a7b6d9",
      publicKey: PLACEHOLDER_PUBLIC_KEY,
    }).replace(/\r\n/g, "\n");
    const preflight = text.slice(text.indexOf("\n:Preflight\n"), text.indexOf("\n:InstallOpenSsh\n"));
    expect(text.indexOf("\n:Preflight\n")).toBeGreaterThan(0);
    expect(text.indexOf("\n:Preflight\n")).toBeLessThan(text.indexOf("\n:InstallOpenSsh\n"));
    expect(preflight).toContain("Get-Service sshd");
    expect(preflight).toContain("listnetworks");
    expect(preflight).toContain("tailscale status");
    expect(preflight).toContain("InterfaceAlias");
    expect(preflight).toContain("vEthernet^|WSL^|Hyper-V^|VirtualBox^|VMware^|ZeroTier^|Tailscale^|Loopback");
    expect(preflight).not.toContain("winget");
    expect(preflight).not.toContain("Add-WindowsCapability");
    expect(text).toContain("OpenSSH Server already installed");
    expect(text).toContain("Skipping capability install");
    expect(text).toContain("ZeroTier already joined");
    expect(text).toContain("Tailscale already connected");
    expect(text).toContain("[Already installed - link to DarkHelpDesk]");
    expect(text).toContain("[1] Local Network (LAN) - 30-Day Auto-Expiry (Software KVM)");
    expect(text).not.toContain("—");
  });

  it("builds a headless quick-connect script with no mode menu", async () => {
    const text = generateHeadlessBat({
      labLanIp: "192.168.1.20",
      labZeroTierIp: "10.241.72.5",
      zerotierNetworkId: "2873fd00f2a7b6d9",
      publicKey: PLACEHOLDER_PUBLIC_KEY,
    }).replace(/\r\n/g, "\n");
    expect(text).not.toContain("[1] Local Network");
    expect(text).not.toContain("[2] ZeroTier");
    expect(text).not.toContain("[3] Tailscale");
    expect(text).not.toContain("Choose 1, 2, or 3");
    expect(text).not.toMatch(/uninstall/i);
    expect(text).toContain("DarkTech-SSH-LAN");
    expect(text).toContain("ssh -o StrictHostKeyChecking=no -o ServerAliveInterval=30 -p 443 -R0:localhost:22 tcp@a.pinggy.io");
    expect(text).not.toContain("—");
    expect(text).not.toContain(" a.pinggy.io");
    expect(text).toContain("$blob");
    expect(text).toContain("PasswordAuthentication no");
    expect(text).toContain("Hostname:");
    expect(text.trimEnd().endsWith("exit")).toBe(true);

    const { app } = await makeTempEnv();
    const preview = await request(app).get("/api/setup-script").query({
      labLanIp: "192.168.1.20",
      zerotierNetworkId: "2873fd00f2a7b6d9",
      variant: "headless",
    });
    expect(preview.status).toBe(200);
    expect(preview.body.filename).toBe("DarkTech-Quick-Connect.bat");
    expect(preview.body.variant).toBe("headless");
    expect(preview.body.script).not.toContain("Choose 1, 2, or 3");
  });

  it("parses onboard inventory and links LAN, ZeroTier, and Tailscale without reinstalling", async () => {
    expect(parseOnboardTarget("192.168.5.20:22")).toEqual({ host: "192.168.5.20", port: 22 });
    expect(parseOnboardTarget("abcd.a.free.pinggy.link:12345")).toEqual({ host: "abcd.a.free.pinggy.link", port: 12345 });
    const stdout = [
      "HOSTNAME=MEDIA-PC",
      "USERNAME=alex",
      "LAN_IP=192.168.5.20",
      "OPENSSH_INSTALLED=1",
      "OPENSSH_RUNNING=1",
      "ZEROTIER_INSTALLED=1",
      "ZEROTIER_JOINED=1",
      "ZEROTIER_IP=10.241.9.9",
      "TAILSCALE_INSTALLED=1",
      "TAILSCALE_CONNECTED=1",
      "TAILSCALE_IP=100.64.1.8",
    ].join("\n");
    const inventory = parseOnboardInventory(stdout, [], "192.168.5.20");
    expect(inventory).toMatchObject({
      hostname: "MEDIA-PC",
      username: "alex",
      lanIp: "192.168.5.20",
      openSshInstalled: true,
      openSshRunning: true,
      zerotierInstalled: true,
      zerotierJoined: true,
      zerotierIp: "10.241.9.9",
      tailscaleInstalled: true,
      tailscaleConnected: true,
      tailscaleIp: "100.64.1.8",
      alreadyInFleet: false,
    });

    const lanScript = buildOnboardApplyScript({
      mode: "lan",
      publicKey: PLACEHOLDER_PUBLIC_KEY,
      labLanIp: "192.168.1.20",
      labZeroTierIp: "10.241.72.5",
      zerotierNetworkId: "2873fd00f2a7b6d9",
    });
    expect(lanScript).toContain("OpenSSH Server already installed");
    expect(lanScript).toContain("if (-not $svc)");
    expect(lanScript).toContain("Add-WindowsCapability");
    expect(lanScript).toContain("FromDays(30)");
    expect(lanScript).toContain("DarkTech-SSH-LAN");
    expect(lanScript).not.toContain("winget install");

    const ztScript = buildOnboardApplyScript({
      mode: "zerotier",
      publicKey: PLACEHOLDER_PUBLIC_KEY,
      labLanIp: "192.168.1.20",
      labZeroTierIp: "10.241.72.5",
      zerotierNetworkId: "2873fd00f2a7b6d9",
    });
    expect(ztScript.indexOf("ZeroTier already installed")).toBeLessThan(ztScript.indexOf("winget install"));
    expect(ztScript).toContain("ZeroTier already joined — linking to DarkHelpDesk");
    expect(ztScript).toContain("DarkTech-SSH-ZT");

    const tsScript = buildOnboardApplyScript({
      mode: "tailscale",
      publicKey: PLACEHOLDER_PUBLIC_KEY,
      labLanIp: "192.168.1.20",
      labZeroTierIp: "10.241.72.5",
      zerotierNetworkId: "2873fd00f2a7b6d9",
    });
    expect(tsScript.indexOf("Tailscale already connected")).toBeLessThan(tsScript.indexOf("winget install"));
    expect(tsScript).toContain("Tailscale already connected — linking to DarkHelpDesk");
    expect(tsScript).toContain("100.64.0.0/10");

    const { ctx, app } = await makeTempEnv();
    const scripts: string[] = [];
    ctx.onboardExec = async (_target, script) => {
      scripts.push(script);
      if (script.includes("HOSTNAME=")) return { stdout };
      if (script.includes("ZEROTIER_IP=")) return { stdout: "ZEROTIER_IP=10.241.9.9\nONBOARD_APPLY_DONE\n" };
      if (script.includes("TAILSCALE_IP=")) return { stdout: "TAILSCALE_IP=100.64.1.8\nONBOARD_APPLY_DONE\n" };
      return { stdout: "LAN_IP=192.168.5.20\nONBOARD_APPLY_DONE\n" };
    };

    const probed = await request(app).post("/api/onboard/probe").send({ target: "192.168.5.20:22", username: "alex" });
    expect(probed.status).toBe(200);
    expect(probed.body.inventory.hostname).toBe("MEDIA-PC");
    expect(probed.body.inventory.zerotierJoined).toBe(true);
    expect(probed.body.notes).toContain("ZeroTier already installed & joined — ready to link");
    expect(probed.body.notes).toContain("Tailscale already connected — ready to link");
    expect(probed.body.notes).toContain("LAN ready — 30-day auto-expiry");

    const lan = await request(app).post("/api/onboard/apply").send({
      target: "192.168.5.20:22",
      username: "alex",
      mode: "lan",
      labLanIp: "192.168.1.20",
      inventory: probed.body.inventory,
    });
    expect(lan.status).toBe(201);
    expect(lan.body.host.connectionMode).toBe("lan");
    expect(lan.body.host.zerotierIp).toBe("192.168.5.20");
    expect(lan.body.host.lanExpiryDays).toBe(30);
    expect(scripts.some((script) => script.includes("DarkTech-SSH-LAN") && script.includes("already installed"))).toBe(true);

    const zt = await request(app).post("/api/onboard/apply").send({
      target: "abcd.a.free.pinggy.link:12345",
      username: "alex",
      mode: "zerotier",
      labLanIp: "192.168.1.20",
      inventory: probed.body.inventory,
    });
    expect(zt.status).toBe(200);
    expect(zt.body.reused).toBe(true);
    expect(zt.body.host.connectionMode).toBe("zerotier");
    expect(zt.body.host.zerotierIp).toBe("10.241.9.9");
    expect(zt.body.host.sshPort).toBe(22);

    const ts = await request(app).post("/api/onboard/apply").send({
      target: "abcd.a.free.pinggy.link:12345",
      username: "alex",
      mode: "tailscale",
      labLanIp: "192.168.1.20",
      inventory: probed.body.inventory,
    });
    expect(ts.status).toBe(200);
    expect(ts.body.host.connectionMode).toBe("tailscale");
    expect(ts.body.host.zerotierIp).toBe("100.64.1.8");

    ctx.onboardExec = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    const failed = await request(app).post("/api/onboard/apply").send({
      target: "192.168.5.21:22",
      username: "alex",
      mode: "lan",
      labLanIp: "192.168.1.20",
      inventory: { ...probed.body.inventory, lanIp: "192.168.5.21", hostname: "OTHER-PC" },
    });
    expect(failed.status).toBe(502);
    expect((await ctx.hosts.list()).some((host) => host.zerotierIp === "192.168.5.21")).toBe(false);
  });

  it("persists lastConnectedAt through the host store", async () => {
    const { env } = await makeTempEnv();
    const store = new HostStore(env.configPath);
    const created = await store.create({ ...sampleHost, name: "Media", hostname: "MEDIA-PC", zerotierIp: "192.168.1.50", connectionMode: "lan" });
    expect(created.lanExpiryDays).toBe(30);
    await store.touchLastConnected(created.id, "2026-12-20T03:04:05.000Z");
    expect((await store.get(created.id))?.lastConnectedAt).toBe("2026-12-20T03:04:05.000Z");
    expect((await store.get(created.id))?.connectionMode).toBe("lan");
  });
});
