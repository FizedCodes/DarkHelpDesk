import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listenEnrollOnly } from "../server/src/dc2/enroll-listener.js";
import { applySshdWithRollback, planEnrollmentSshd } from "../scripts/lab/enrollment-setup.mjs";

const SAMPLE_SSHD = `Port 22
Port 47822
Match LocalPort 47822
    AllowUsers dhd-dc2
    AuthorizedKeysFile C:/ProgramData/ssh/dhd-dc2_authorized_keys
    PasswordAuthentication no
`;

describe("v1.24.34 enrollment paths", () => {
  it("pins the Tailscale, LAN, ZeroTier, and IPv6 client endpoints", async () => {
    const installer = await fs.readFile(path.join(process.cwd(), "scripts/connectivity/Install-Agent.ps1"), "utf8");
    expect(installer).toContain("https://lab.mouse-rudd.ts.net/api/connectivity/enroll");
    expect(installer).toContain("http://192.168.5.110:3845/api/connectivity/enroll");
    expect(installer).toContain("http://10.241.72.0:3845/api/connectivity/enroll");
    expect(installer).toContain("dhd-enroll@[");
    expect(installer).toContain("IPv6 SSH 47822");
    expect(installer).toContain('via " + $enrollPath');
    expect(installer).not.toContain("47823");
    expect(installer).not.toContain(":3844/api/connectivity/enroll");
    const tailscaleAt = installer.indexOf("Invoke-HttpEnroll -Url $enrollTailscaleUrl");
    const lanAt = installer.indexOf("Invoke-HttpEnroll -Url $enrollLanUrl");
    const ztAt = installer.indexOf("Invoke-HttpEnroll -Url $enrollZeroTierUrl");
    const sshAt = installer.indexOf("IPv6 SSH 47822");
    expect(installer).toContain("UTF8Encoding($false)");
    expect(installer).toContain("$enrolled.labClientPublicKey");
    expect(installer).toContain("if (-not $enrolled -and $routes.ipv6)");
    expect(tailscaleAt).toBeGreaterThan(0);
    expect(lanAt).toBeGreaterThan(tailscaleAt);
    expect(ztAt).toBeGreaterThan(lanAt);
    expect(sshAt).toBeGreaterThan(ztAt);
  });

  it("serves only enroll and health on the enroll-only listener", async () => {
    const listener = await listenEnrollOnly({
      address: "127.0.0.1",
      port: 0,
      enroll: async () => ({
        ok: true,
        hostId: "h1",
        reverseSshPort: 23001,
        updated: false,
        pendingApproval: false,
        agent: { hostId: "h1" },
      }),
    });
    const base = `http://127.0.0.1:${listener.port}`;
    try {
      const health = await fetch(`${base}/health`);
      expect(health.status).toBe(200);
      const denied = await Promise.all(
        ["/api/hosts", "/api/settings", "/api/connectivity/installer", "/"].map((route) => fetch(`${base}${route}`)),
      );
      for (const res of denied) expect(res.status).toBe(404);
      const bad = await fetch(`${base}/api/connectivity/enroll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "short" }),
      });
      expect(bad.status).toBe(400);
      const extra = await fetch(`${base}/api/connectivity/enroll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: "enrollment-token",
          machineId: "m1",
          hostname: "PC",
          windowsUsername: "user",
          publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEnrollmentKeyAAAA000000000001 pc",
          unexpected: true,
        }),
      });
      expect(extra.status).toBe(400);
      const huge = await fetch(`${base}/api/connectivity/enroll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "x".repeat(20000) }),
      });
      expect(huge.status).toBe(413);
    } finally {
      await listener.close();
    }
  });

  it("restores sshd_config when sshd -t fails", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dhd-sshd-"));
    const configPath = path.join(dir, "sshd_config");
    await fs.writeFile(configPath, SAMPLE_SSHD);
    const planned = planEnrollmentSshd(SAMPLE_SSHD, {
      authorizedKeysPath: "C:/ProgramData/ssh/dhd-enroll_authorized_keys",
      forceCommand: "powershell.exe -File C:/ProgramData/ssh/dhd-enroll.ps1",
    });
    expect(planned).toContain("Match LocalPort 47822 User dhd-dc2");
    expect(planned).toContain("Match LocalPort 47822 User dhd-enroll");
    expect(planned).toContain("AllowUsers dhd-dc2");
    expect(planned).toContain("ForceCommand");
    const failed = applySshdWithRollback({
      configPath,
      authorizedKeysPath: "C:/ProgramData/ssh/dhd-enroll_authorized_keys",
      forceCommand: "powershell.exe -File C:/ProgramData/ssh/dhd-enroll.ps1",
      validate: () => false,
    });
    expect(failed.ok).toBe(false);
    expect(failed.restored).toBe(true);
    expect(await fs.readFile(configPath, "utf8")).toBe(SAMPLE_SSHD);
    const passed = applySshdWithRollback({
      configPath,
      authorizedKeysPath: "C:/ProgramData/ssh/dhd-enroll_authorized_keys",
      forceCommand: "powershell.exe -File C:/ProgramData/ssh/dhd-enroll.ps1",
      validate: () => true,
    });
    expect(passed.ok).toBe(true);
    expect(await fs.readFile(configPath, "utf8")).toContain("User dhd-enroll");
  });
});
