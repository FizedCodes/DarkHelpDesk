import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { formatLastCheck, formatLastSeen, formatLockPill } from "../client/src/fleetFormat.js";
import type { FriendHost } from "../client/src/types.js";
import { ProbeService } from "../server/src/hosts/probe.js";
import { DashboardStore } from "../server/src/dashboard/store.js";
import { discoverLan, fleetMatch } from "../server/src/lanDiscovery.js";
import { parseCaptureMetadata, readPngDimensions } from "../server/src/screenshots/layout.js";
import { cleanClixml } from "../server/src/ssh/client.js";
import { parseHostInput } from "../server/src/hosts/schema.js";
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
`;

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

describe("PR 10 audit fixes", () => {
  it("returns ARP neighbors immediately even if hostname lookup is slow", async () => {
    const started = Date.now();
    const result = await discoverLan([], {
      enableSweep: false,
      deadlineMs: 250,
      networkInterfaces: () => ({ Ethernet: [iface("192.168.1.20")] }),
      readArp: async () => ARP_FIXTURE,
      probePort: async () => false,
      resolveHostname: () => new Promise((resolve) => setTimeout(() => resolve("SLOW-PC"), 2_000)),
    });
    expect(Date.now() - started).toBeLessThan(1_200);
    expect(result.devices.map((device) => device.ip).sort()).toEqual(["192.168.1.40", "192.168.1.50"]);
    expect(result.timedOut).toBe(true);
  });

  it("matches existing Fleet hosts by hostname as well as IP", async () => {
    const fleet = [
      {
        id: "media",
        ...parseHostInput({ ...sampleHost, name: "Media", hostname: "MEDIA-PC", zerotierIp: "10.241.0.50" }),
      },
    ];
    expect(fleetMatch("192.168.1.50", fleet as never, "media-pc")).toEqual({ alreadyInFleet: true, existingHostId: "media" });
    const result = await discoverLan(fleet as never, {
      enableSweep: false,
      deadlineMs: 1500,
      networkInterfaces: () => ({ Ethernet: [iface("192.168.1.20")] }),
      readArp: async () => ARP_FIXTURE,
      probePort: async () => false,
      resolveHostname: async (ip) => (ip === "192.168.1.50" ? "MEDIA-PC" : null),
    });
    expect(result.devices.find((device) => device.ip === "192.168.1.50")).toMatchObject({
      hostname: "MEDIA-PC",
      alreadyInFleet: true,
      existingHostId: "media",
    });
  });

  it("strips CLIXML progress noise and extracts real PowerShell errors", () => {
    const progress = `#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T></TN></Obj></Objs>`;
    expect(cleanClixml(progress)).toBe("");
    const failed = `#< CLIXML\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="Error">The term 'foo' is not recognized._x000D__x000A_</S></Objs>`;
    expect(cleanClixml(failed)).toContain("The term 'foo' is not recognized.");
    expect(cleanClixml(failed)).not.toContain("CLIXML");
    expect(cleanClixml(failed)).not.toContain("<Objs");
  });

  it("parses BOM-prefixed monitors.json and falls back to PNG IHDR dimensions", () => {
    const bom = `\uFEFF${JSON.stringify([
      { id: "monitor-1", name: "DISPLAY1", file: "mon-1.png", x: 0, y: 0, width: 1920, height: 1080, primary: true },
    ])}`;
    const parsed = parseCaptureMetadata(bom);
    expect(parsed?.monitors[0]).toMatchObject({ width: 1920, height: 1080, file: "mon-1.png" });
    expect(readPngDimensions(PNG_1X1)).toEqual({ width: 1, height: 1 });
    expect(parseCaptureMetadata("not-json")).toBeNull();
  });

  it("tracks lock transitions and formats lock duration plus Just now labels", async () => {
    const env = await makeTempEnv();
    const dashboard = new DashboardStore(env.env.dashboardPath);
    await dashboard.load();
    const host = { id: "lock-host", ...parseHostInput(sampleHost) };
    const probes = new ProbeService(200, 60_000, async () => [host], dashboard);
    probes.noteLockState(host.id, true);
    const first = probes.getStatus(host.id);
    expect(first.locked).toBe(true);
    expect(first.lockStateChangedAt).toBeTruthy();
    const stamped = first.lockStateChangedAt;
    probes.noteLockState(host.id, true);
    expect(probes.getStatus(host.id).lockStateChangedAt).toBe(stamped);
    await new Promise((resolve) => setTimeout(resolve, 5));
    probes.noteLockState(host.id, false);
    expect(probes.getStatus(host.id).locked).toBe(false);
    expect(probes.getStatus(host.id).lockStateChangedAt).not.toBe(stamped);

    const lockedAt = new Date(Date.now() - 14 * 60_000).toISOString();
    const unlockedAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    expect(formatLockPill(true, lockedAt)?.label).toBe("Locked · 14m");
    expect(formatLockPill(false, unlockedAt)?.label).toBe("Unlocked · 2h");
    expect(formatLockPill(true, new Date().toISOString())?.label).toBe("Locked · < 1m");

    const online = {
      status: {
        hostId: "lock-host",
        online: true,
        lastSeen: new Date().toISOString(),
        lastChecked: new Date().toISOString(),
        latencyMs: 4,
        error: null,
        activeRoute: "lab" as const,
        activeRouteLabel: "Direct",
        routeMode: "lab" as const,
      },
    } as Pick<FriendHost, "status">;
    expect(formatLastSeen(online, online.status).text).toBe("Just now");
    expect(formatLastCheck(online.status?.lastChecked).text).toBe("Just now");
    expect(formatLastCheck(new Date(Date.now() - 120_000).toISOString()).text).not.toBe("Just now");
  });

  it("returns a friendly ZeroTier members payload when API settings are missing", async () => {
    const { app } = await makeTempEnv();
    const response = await request(app).get("/api/zerotier/members");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      configured: false,
      members: [],
    });
    expect(String(response.body.message)).toMatch(/ZeroTier API token and Network ID/i);
  });

  it("leaves zero PowerShell timer ScriptBlock callbacks in server/src", async () => {
    const files: string[] = [];
    const walk = async (dir: string) => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(abs);
        else if (entry.name.endsWith(".ts")) files.push(abs);
      }
    };
    await walk(path.join(root, "server/src"));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const source = await fs.readFile(file, "utf8");
      expect(source, file).not.toMatch(/System\.Threading\.Timer|System\.Timers\.Timer|Register-ObjectEvent|TimerCallback/);
    }
  });
});
