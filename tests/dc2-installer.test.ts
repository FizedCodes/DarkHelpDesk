import fs from "node:fs/promises";
import path from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { extractPayload, redactSecrets } from "../server/src/dc2/bat.js";
import { decideOnboarding, type DetectionInput } from "../server/src/dc2/detect.js";
import { mintTailscaleAuthKey } from "../server/src/dc2/tailscale.js";
import { makeTempEnv, sampleHost } from "./helpers.js";

function base(overrides: Partial<DetectionInput> = {}): DetectionInput {
  return {
    tailscaleInstalled: false,
    tailscaleJoined: false,
    zerotierInstalled: false,
    zerotierJoined: false,
    globalIpv6: false,
    labIpv6Reachable: false,
    labLanReachable: false,
    sameLanSubnet: false,
    tailscaleSecretPresent: true,
    zerotierTokenPresent: true,
    ...overrides,
  };
}

function readStoreZip(zip: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const size = zip.readUInt32LE(offset + 18);
    const name = zip.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const start = offset + 30 + nameLen + extraLen;
    files.set(name, zip.subarray(start, start + size));
    offset = start + size;
  }
  return files;
}

describe("installer detection decision matrix", () => {
  it("does full onboarding when Lab is on the LAN", () => {
    const decision = decideOnboarding(base({ labLanReachable: true, globalIpv6: true, labIpv6Reachable: true }));
    expect(decision.branch).toBe("lan-full");
    expect(decision.installTailscale).toBe(true);
    expect(decision.installZeroTier).toBe(true);
    expect(decision.setupIpv6Tunnel).toBe(true);
    expect(decision.promptMeshChoice).toBe(false);
    expect(decision.screen).toContain("Lab is on the LAN. Installing Tailscale and ZeroTier, and the IPv6 reverse tunnel if IPv6 works.");
  });

  it("treats the Lab subnet as LAN even when the TCP probe is down", () => {
    const decision = decideOnboarding(base({ sameLanSubnet: true }));
    expect(decision.branch).toBe("lan-full");
    expect(decision.setupIpv6Tunnel).toBe(false);
    expect(decision.skipped).toContain("Skipped IPv6 reverse tunnel: IPv6 is off.");
  });

  it("uses only the IPv6 reverse link when Lab is remote and IPv6 works", () => {
    const decision = decideOnboarding(base({ globalIpv6: true, labIpv6Reachable: true }));
    expect(decision.branch).toBe("ipv6-only");
    expect(decision.setupIpv6Tunnel).toBe(true);
    expect(decision.installTailscale).toBe(false);
    expect(decision.installZeroTier).toBe(false);
    expect(decision.screen).toContain(
      "Lab is not on the LAN. IPv6 works. Setting up the IPv6 reverse SSH link only. Mesh can be added later from the dashboard.",
    );
  });

  it("uses mesh already installed when Lab is remote and IPv6 is off", () => {
    const decision = decideOnboarding(base({ tailscaleInstalled: true, tailscaleJoined: true }));
    expect(decision.branch).toBe("existing-mesh");
    expect(decision.promptMeshChoice).toBe(false);
    expect(decision.screen).toContain("Lab is not on the LAN. Using the mesh already installed on this PC.");
  });

  it("prompts for ZeroTier or Tailscale when Lab is remote, IPv6 is off, and no mesh is installed", () => {
    const prompt = decideOnboarding(base());
    expect(prompt.branch).toBe("mesh-prompt");
    expect(prompt.promptMeshChoice).toBe(true);
    expect(prompt.screen).toEqual([
      "DHD Connectivity Agent",
      "Detecting Tailscale, ZeroTier, IPv6, and Lab LAN...",
      "Lab is not on the LAN and IPv6 is off.",
      "[1] ZeroTier headless, joined to network 2873fd00f2a7b6d9",
      "[2] Tailscale, joined to the tailnet",
      "Choose 1 or 2:",
    ]);
    const zt = decideOnboarding(base({ meshChoice: "zerotier" }));
    expect(zt.installZeroTier).toBe(true);
    expect(zt.installTailscale).toBe(false);
    const ts = decideOnboarding(base({ meshChoice: "tailscale" }));
    expect(ts.installTailscale).toBe(true);
    expect(ts.installZeroTier).toBe(false);
  });

  it("skips a missing Tailscale secret and marks ZeroTier pending without a token", () => {
    const lan = decideOnboarding(base({ labLanReachable: true, tailscaleSecretPresent: false, zerotierTokenPresent: false }));
    expect(lan.installTailscale).toBe(false);
    expect(lan.joinTailscale).toBe(false);
    expect(lan.installZeroTier).toBe(true);
    expect(lan.skipped).toContain("Skipped Tailscale: no one-time auth key is configured.");
    expect(lan.skipped).toContain("ZeroTier pending approval");
  });

  it("requires both a global IPv6 address and a successful Lab IPv6 connect", () => {
    expect(decideOnboarding(base({ globalIpv6: true, labIpv6Reachable: false })).branch).toBe("mesh-prompt");
    expect(decideOnboarding(base({ globalIpv6: false, labIpv6Reachable: true })).ipv6On).toBe(false);
  });
});

describe("self-contained installer bat", () => {
  it("round-trips the embedded payload as one bat and keeps secrets out of API logs", async () => {
    const { app, env } = await makeTempEnv();
    await fs.mkdir(env.dc2ToolsDir, { recursive: true });
    await fs.writeFile(path.join(env.dc2ToolsDir, "dhd-connectivity-agent.exe"), Buffer.from("MZ-fake-agent"));
    const created = await request(app).post("/api/hosts").send({ ...sampleHost, name: "Ivan", hostname: "IVAN-PC" });
    const id = created.body.host.id as string;
    const secretKey = "tskey-auth-one-time-test-secret";
    const ztToken = "zt-central-token-secret";
    const saved = await request(app).put("/api/settings/dc2").send({
      labHostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly000000000000 lab",
      tailscaleAuthKey: secretKey,
      zerotierApiToken: ztToken,
    });
    expect(saved.status).toBe(200);
    expect(JSON.stringify(saved.body)).not.toContain(secretKey);
    expect(JSON.stringify(saved.body)).not.toContain(ztToken);
    expect(saved.body.dc2TailscaleAuthKeyConfigured).toBe(true);
    const dashboard = await fs.readFile(env.dashboardPath, "utf8");
    expect(dashboard).not.toContain(secretKey);
    expect(dashboard).not.toContain(ztToken);
    const connectivity = await fs.readFile(env.connectivityPath, "utf8");
    expect(connectivity).toContain(secretKey);
    expect(connectivity).toContain(ztToken);

    const listedBefore = await request(app).get("/api/dc2");
    expect(JSON.stringify(listedBefore.body)).not.toContain(secretKey);
    expect(JSON.stringify(listedBefore.body)).not.toContain(ztToken);

    const res = await request(app)
      .post("/api/connectivity/installer")
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        response.on("end", () => callback(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toBe('attachment; filename="Install-DHD-Connectivity-Agent.bat"');
    const bat = Buffer.from(res.body).toString("utf8");
    expect(bat.startsWith("@echo off")).toBe(true);
    expect(bat).toContain("Verb RunAs");
    expect(bat).toContain("%ProgramData%\\DHD\\install.log");
    expect(bat).not.toContain(secretKey);
    const zip = extractPayload(bat);
    const files = readStoreZip(zip);
    expect([...files.keys()].sort()).toEqual(
      ["Install-Agent.ps1", "Uninstall-Agent.ps1", "dhd-connectivity-agent.exe", "enroll_ed25519", "install.json", "known_hosts"].sort(),
    );
    expect(files.get("dhd-connectivity-agent.exe")?.toString()).toBe("MZ-fake-agent");
    const installJson = JSON.parse(files.get("install.json")!.toString("utf8")) as { tailscaleAuthKey: string; zerotierApiToken: string; enrollmentToken: string };
    expect(installJson.tailscaleAuthKey).toBe(secretKey);
    expect(installJson.zerotierApiToken).toBe(ztToken);
    expect(installJson.enrollmentToken.length).toBeGreaterThan(8);
    expect(files.has("host_ed25519")).toBe(false);
    expect(files.get("enroll_ed25519")!.toString("utf8")).toContain("PRIVATE KEY");
    const paths = JSON.parse(files.get("install.json")!.toString("utf8")) as {
      enrollTailscaleUrl: string;
      enrollLanUrl: string;
      enrollZeroTierUrl: string;
      enrollSshPort: number;
    };
    expect(paths.enrollTailscaleUrl).toBe("https://lab.mouse-rudd.ts.net/api/connectivity/enroll");
    expect(paths.enrollLanUrl).toBe("http://192.168.5.110:3845/api/connectivity/enroll");
    expect(paths.enrollZeroTierUrl).toBe("http://10.241.0.2:3845/api/connectivity/enroll");
    expect(paths.enrollSshPort).toBe(47822);
    expect(redactSecrets(`joined with ${secretKey}`, [secretKey])).toBe("joined with [redacted]");

    const after = JSON.parse(await fs.readFile(env.connectivityPath, "utf8")) as { tailscaleAuthKey: string };
    expect(after.tailscaleAuthKey).toBe("");

    const hosts = await request(app).get("/api/hosts");
    expect(hosts.body.hosts.some((host: { name: string }) => host.name === "Ivan")).toBe(true);
    expect(hosts.body.hosts[0].hostname).toBe("IVAN-PC");
  });

  it("mints a one-time preauthorized Tailscale key and never marks it reusable", async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const minted = await mintTailscaleAuthKey("ts-api-token", (async (url, init) => {
      calls.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ key: "tskey-auth-minted", expires: "2027-01-01T05:00:00Z" }), { status: 200 });
    }) as typeof fetch);
    expect(minted.key).toBe("tskey-auth-minted");
    expect(calls[0]?.url).toContain("/api/v2/tailnet/-/keys");
    expect(calls[0]?.body).toContain('"reusable":false');
    expect(calls[0]?.body).toContain('"preauthorized":true');
    expect(calls[0]?.body).toContain('"expirySeconds":3600');
  });

  it("keeps already-registered hosts listed after friend-onboarding buttons are removed", async () => {
    const { app } = await makeTempEnv();
    const created = await request(app).post("/api/hosts").send({ ...sampleHost, name: "Ivan", hostname: "IVAN-PC", zerotierIp: "10.241.0.44" });
    expect(created.status).toBe(201);
    const listed = await request(app).get("/api/hosts");
    expect(listed.body.hosts).toHaveLength(1);
    expect(listed.body.hosts[0].name).toBe("Ivan");
    expect(listed.body.hosts[0].zerotierIp).toBe("10.241.0.44");
    const fleet = await fs.readFile(path.join(process.cwd(), "client/src/pages/FleetPage.tsx"), "utf8");
    const mobile = await fs.readFile(path.join(process.cwd(), "client/src/components/mobile/MobileFleetScreen.tsx"), "utf8");
    expect(fleet).not.toContain("Install DHD Connectivity Agent");
    expect(fleet).toContain("Download installer");
    expect(fleet).toContain("Add manually (advanced)");
    expect(fleet).toContain("Copy to the PC, double-click, pick how it connects.");
    expect(fleet).not.toContain("DHD-Connectivity-Agent-${host.hostname}.zip");
    expect(fleet).toContain("Finish onboarding (add mesh leg)");
    expect(fleet).not.toContain("Setup Script (.bat)");
    expect(fleet).not.toContain("Headless Onboard");
    expect(mobile).not.toContain("Setup Script (.bat)");
    expect(mobile).not.toContain("Headless Onboard");
    expect(mobile).not.toContain("Install DHD Connectivity Agent");
    expect(mobile).toContain("Download installer");
  });
});
