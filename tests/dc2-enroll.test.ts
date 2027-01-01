import fs from "node:fs/promises";
import path from "node:path";
import request from "supertest";
import { utils } from "ssh2";
import { beforeEach, describe, expect, it } from "vitest";
import { extractPayload } from "../server/src/dc2/bat.js";
import { resetEnrollmentRateLimitForTest } from "../server/src/dc2/enroll.js";
import { makeTempEnv, sampleHost } from "./helpers.js";

const PUB_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEnrollmentKeyAAAA000000000001 pc-a";
const PUB_B = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEnrollmentKeyBBBB000000000002 pc-b";
const MAINFRAME = 'restrict,port-forwarding,permitlisten="127.0.0.1:23000" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMainframeKeep00000000000001 dhd-1bda9c5e';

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

async function downloadInstaller(app: Awaited<ReturnType<typeof makeTempEnv>>["app"]) {
  const res = await request(app)
    .post("/api/connectivity/installer")
    .buffer(true)
    .parse((response, callback) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => callback(null, Buffer.concat(chunks)));
    });
  return Buffer.from(res.body).toString("utf8");
}

describe("generic connectivity enrollment", () => {
  beforeEach(() => resetEnrollmentRateLimitForTest());

  it("enrolls a new PC, dedupes the same machine, and leaves existing authorized_keys lines alone", async () => {
    const { app, env } = await makeTempEnv();
    await fs.mkdir(env.dc2ToolsDir, { recursive: true });
    await fs.writeFile(path.join(env.dc2ToolsDir, "dhd-connectivity-agent.exe"), Buffer.from("MZ-fake-agent"));
    await fs.mkdir(path.dirname(env.dc2AuthorizedKeysPath), { recursive: true });
    await fs.writeFile(env.dc2AuthorizedKeysPath, `${MAINFRAME}\n`);
    await request(app).put("/api/settings/dc2").send({
      labHostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly000000000000 lab",
    });
    const existing = await request(app).post("/api/hosts").send({
      ...sampleHost,
      name: "Mainframe",
      hostname: "MAINFRAME",
      zerotierIp: "10.241.0.9",
    });
    expect(existing.status).toBe(201);

    const bat = await downloadInstaller(app);
    const files = readStoreZip(extractPayload(bat));
    expect(files.has("host_ed25519")).toBe(false);
    expect(files.get("install.json")!.toString("utf8")).not.toContain("PRIVATE KEY");
    const install = JSON.parse(files.get("install.json")!.toString("utf8")) as { enrollmentToken: string; labLanIp: string };
    expect(install.labLanIp).toBe("192.168.5.110");

    const enrolled = await request(app).post("/api/connectivity/enroll").send({
      token: install.enrollmentToken,
      machineId: "machine-ivan",
      hostname: "IVAN-PC",
      windowsUsername: "ivan",
      publicKey: PUB_A,
      zerotierIp: "10.241.0.44",
    });
    expect(enrolled.status).toBe(200);
    expect(enrolled.body.updated).toBe(false);
    expect(enrolled.body.agent.privateKey).toBeUndefined();
    expect(enrolled.body.agent.ddnsEnabled).toBe(false);
    const savedHosts = JSON.parse(await fs.readFile(env.configPath, "utf8")).hosts;
    const sshKeyPath = savedHosts.find((host: { id: string }) => host.id === enrolled.body.hostId).sshKeyPath;
    const privateKey = utils.parseKey(await fs.readFile(sshKeyPath));
    if (privateKey instanceof Error || Array.isArray(privateKey)) throw new Error("Expected one access key");
    expect(enrolled.body.labClientPublicKey).toBe(privateKey.type + " " + privateKey.getPublicSSH().toString("base64"));
    const hosts = await request(app).get("/api/hosts");
    expect(hosts.body.hosts.some((host: { hostname: string }) => host.hostname === "IVAN-PC")).toBe(true);
    expect(hosts.body.hosts.some((host: { name: string }) => host.name === "Mainframe")).toBe(true);

    const retry = {
      token: install.enrollmentToken,
      machineId: "machine-ivan",
      hostname: "IVAN-PC",
      windowsUsername: "ivan",
      publicKey: PUB_A,
      zerotierIp: "10.241.0.45",
    };
    const [again, fallback] = await Promise.all([0, 1].map(() => request(app).post("/api/connectivity/enroll").send(retry)));
    expect(fallback.status).toBe(200);
    expect(fallback.body.hostId).toBe(enrolled.body.hostId);
    expect(fallback.body.reverseSshPort).toBe(enrolled.body.reverseSshPort);
    expect(again.body.labClientPublicKey).toBe(enrolled.body.labClientPublicKey);
    expect(again.status).toBe(200);
    expect(again.body.updated).toBe(true);
    expect(again.body.hostId).toBe(enrolled.body.hostId);
    const after = await request(app).get("/api/hosts");
    expect(after.body.hosts.filter((host: { hostname: string }) => host.hostname === "IVAN-PC")).toHaveLength(1);

    const second = await request(app).post("/api/connectivity/enroll").send({
      token: install.enrollmentToken,
      machineId: "machine-carter",
      hostname: "CARTER-PC",
      windowsUsername: "carter",
      publicKey: PUB_B,
      tailscaleIp: "100.64.1.20",
    });
    expect(second.status).toBe(200);
    const keys = await fs.readFile(env.dc2AuthorizedKeysPath, "utf8");
    const lines = keys.split(/\r?\n/).filter((line) => line.trim());
    expect(lines[0]).toBe(MAINFRAME);
    expect(lines.filter((line) => line.includes("EnrollmentKeyAAAA"))).toHaveLength(1);
    expect(lines.filter((line) => line.includes("EnrollmentKeyBBBB"))).toHaveLength(1);
    expect(lines).toHaveLength(3);
    const log = await fs.readFile(path.join(env.logRoot, "enrollment.log"), "utf8");
    expect(log).toContain("machine-ivan");
    expect(log).not.toContain(install.enrollmentToken);
  });

  it("rejects an expired or revoked enrollment token", async () => {
    const { app, env } = await makeTempEnv();
    await fs.mkdir(env.dc2ToolsDir, { recursive: true });
    await fs.writeFile(path.join(env.dc2ToolsDir, "dhd-connectivity-agent.exe"), Buffer.from("MZ-fake-agent"));
    await request(app).put("/api/settings/dc2").send({
      labHostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly000000000000 lab",
    });
    const bat = await downloadInstaller(app);
    const token = (JSON.parse(readStoreZip(extractPayload(bat)).get("install.json")!.toString("utf8")) as { enrollmentToken: string }).enrollmentToken;
    const stored = JSON.parse(await fs.readFile(env.connectivityPath, "utf8")) as { enrollmentTokenHash: string };
    expect(stored.enrollmentTokenHash).toMatch(/^[a-f0-9]{64}$/);

    await fs.writeFile(
      env.connectivityPath,
      `${JSON.stringify({ ...JSON.parse(await fs.readFile(env.connectivityPath, "utf8")), enrollmentExpiresAt: "2020-01-01T00:00:00.000Z" }, null, 2)}\n`,
    );
    const expiredApp = await makeTempEnv({
      configPath: env.configPath,
      dashboardPath: env.dashboardPath,
      connectivityPath: env.connectivityPath,
      dc2RegistryPath: env.dc2RegistryPath,
      dc2AuthorizedKeysPath: env.dc2AuthorizedKeysPath,
      dc2ToolsDir: env.dc2ToolsDir,
      logRoot: env.logRoot,
    });
    const expired = await request(expiredApp.app).post("/api/connectivity/enroll").send({
      token,
      machineId: "machine-expired",
      hostname: "OLD-PC",
      windowsUsername: "alex",
      publicKey: PUB_A,
      lanIp: "192.168.5.40",
    });
    expect(expired.status).toBe(401);

    const fresh = await makeTempEnv();
    await fs.mkdir(fresh.env.dc2ToolsDir, { recursive: true });
    await fs.writeFile(path.join(fresh.env.dc2ToolsDir, "dhd-connectivity-agent.exe"), Buffer.from("MZ-fake-agent"));
    await request(fresh.app).put("/api/settings/dc2").send({
      labHostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly000000000000 lab",
    });
    const freshBat = await downloadInstaller(fresh.app);
    const oldToken = (JSON.parse(readStoreZip(extractPayload(freshBat)).get("install.json")!.toString("utf8")) as { enrollmentToken: string }).enrollmentToken;
    const regenerated = await request(fresh.app).post("/api/connectivity/installer/regenerate");
    expect(regenerated.status).toBe(200);
    const revoked = await request(fresh.app).post("/api/connectivity/enroll").send({
      token: oldToken,
      machineId: "machine-revoked",
      hostname: "REVOKED-PC",
      windowsUsername: "alex",
      publicKey: PUB_B,
      lanIp: "192.168.5.41",
    });
    expect(revoked.status).toBe(401);
  });
});
