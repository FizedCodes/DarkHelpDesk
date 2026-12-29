import fs from "node:fs/promises";
import path from "node:path";
import type { Client } from "ssh2";
import { describe, expect, it } from "vitest";
import { visibleCleanup, visibleOrchestrator } from "../server/src/actions/runner.js";
import { interactiveMonitorScript, monitorCleanupScript } from "../server/src/remote/monitors.js";
import { INSPECT_SCRIPT } from "../server/src/remote/network.js";
import { encodeUltraVncIniPassword, encodeVncPassword } from "../server/src/remote/vnc-password.js";
import { startVncScript, ultraVncIni, VncSessionManager, vncCleanupScript } from "../server/src/remote/vnc.js";
import { startScreenshotCapture } from "../server/src/screenshots/capture.js";
import { captureCleanupScript, captureOrchestratorScript } from "../server/src/screenshots/script.js";
import { execCommand, type SshGateway } from "../server/src/ssh/client.js";
import type { FriendHost, SshRouteId } from "../server/src/types.js";
import { createFakeConn, type FakeConn, type FakeResult } from "./fake-ssh.js";
import { makeTempEnv } from "./helpers.js";

const host: FriendHost = {
  id: "host-1",
  name: "Alex",
  hostname: "ALEX-PC",
  zerotierIp: "10.241.0.10",
  sshUsername: "alex",
  sshPort: 22,
  sshKeyPath: "/tmp/missing-key",
  notes: "",
  routes: { lab: { host: "10.241.0.10", port: 22 }, grokbot: null },
  routeOverride: "inherit",
  primaryRoute: "lab",
  autoFailover: true,
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("silent one-shot tasks never show a window", () => {
  for (const [label, script] of [
    ["screenshot", captureOrchestratorScript("DarkHelpDesk-Cap-x")],
    ["monitor query", interactiveMonitorScript("DarkHelpDesk-Mon-x")],
  ] as const) {
    it(`${label} launches through a windowless host with battery-safe, time-limited, hidden settings`, () => {
      expect(script).toContain("wscript.exe");
      expect(script).toContain("//B //Nologo");
      expect(script).toContain(`", 0, True'`);
      expect(script).toContain("--headless powershell.exe");
      expect(script).toContain("Windows Script Host\\Settings");
      expect(script).not.toMatch(/-Execute 'powershell\.exe'/);
      expect(script).toMatch(/New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries .*-ExecutionTimeLimit .* -Hidden/);
    });
  }

  it("cleanup stops, unregisters and deletes the temp folder", () => {
    for (const [script, dir] of [
      [captureCleanupScript("T"), "C:\\Windows\\Temp\\dt-cap"],
      [monitorCleanupScript("T"), "C:\\Windows\\Temp\\dt-mon-T"],
    ] as const) {
      expect(script).toContain("Stop-ScheduledTask -TaskName 'T'");
      expect(script).toContain("Unregister-ScheduledTask -TaskName 'T'");
      expect(script).toContain(`Remove-Item -Recurse -Force '${dir}'`);
    }
  });

  it("network check suppresses progress output and guards netsh wlan location prompts", () => {
    expect(INSPECT_SCRIPT).toContain("$ProgressPreference = 'SilentlyContinue'");
    expect(INSPECT_SCRIPT).toContain("ConsentStore\\location");
    expect(INSPECT_SCRIPT).toContain("curl.exe");
    expect(INSPECT_SCRIPT).not.toContain("System.Threading.Timer");
    expect(INSPECT_SCRIPT).not.toContain("[Environment]::Exit(124)");
  });
});

describe("visible fix runner", () => {
  it("opens a visible window that auto-closes after 10 seconds and starts on battery", () => {
    const script = visibleOrchestrator("DarkHelpDesk-Act-x", "Write-Host 'step'");
    expect(script).toContain("-Execute 'cmd.exe'");
    expect(script).toContain("-WindowStyle Normal");
    expect(script).toContain("timeout /t 10 /nobreak");
    expect(script).toContain("-AllowStartIfOnBatteries");
    expect(script).not.toContain(" -Hidden");
    expect(script).toContain("started.txt");
    expect(script).toContain("done.txt");
  });

  it("cleanup waits for the window to start and finish before deleting the task", () => {
    const script = visibleCleanup("DarkHelpDesk-Act-x");
    const startWait = script.indexOf("$startDeadline");
    const unregister = script.indexOf("Unregister-ScheduledTask");
    expect(startWait).toBeGreaterThan(-1);
    expect(unregister).toBeGreaterThan(startWait);
    expect(script).toContain("Remove-Item -Recurse -Force 'C:\\Windows\\Temp\\dt-act'");
  });
});

describe("VNC launcher pre-seeding and loopback binding", () => {
  it("TightVNC: writes every setting before creating the SYSTEM service", () => {
    const script = startVncScript("tight", "C:\\Windows\\Temp\\dt-vnc\\tvnserver.exe", "DHDVNCtest", "Abcd1234");
    const createAt = script.indexOf("New-Service");
    expect(createAt).toBeGreaterThan(0);
    for (const needle of [
      "'LoopbackOnly' -Value 1",
      "'AllowLoopback' -Value 1",
      "'RfbPort' -Value 5900",
      "'AcceptHttpConnections' -Value 0",
      "'RunControlInterface' -Value 0",
      "'UseVncAuthentication' -Value 1",
      `'Password' -Value (Convert-HexToBytes '${encodeVncPassword("Abcd1234")}')`,
      "New-NetFirewallRule",
      "HKEY_USERS\\S-1-5-18\\Software\\TightVNC\\Server",
    ]) {
      const at = script.indexOf(needle);
      expect(at, needle).toBeGreaterThan(-1);
      expect(at, `${needle} before New-Service`).toBeLessThan(createAt);
    }
    expect(script).toContain(`$bin = '"' + $exe + '" -service'`);
    expect(script).toContain("Port 5900 is already in use");
    expect(script).toContain("bound a non-loopback address");
  });

  it("UltraVNC: ini has a checksummed password, no tray icon, loopback-only", () => {
    const ini = ultraVncIni("Abcd1234");
    const passwd = encodeUltraVncIniPassword("Abcd1234");
    expect(passwd).toMatch(/^[0-9A-F]{18}$/);
    const bytes = Buffer.from(passwd.slice(0, 16), "hex");
    const checksum = bytes.reduce((sum, b) => (sum + b) & 0xff, 0);
    expect(parseInt(passwd.slice(16), 16)).toBe(checksum);
    for (const line of [`passwd=${passwd}`, "DisableTrayIcon=1", "LoopbackOnly=1", "AllowLoopback=1", "PortNumber=5900", "AutoPortSelect=0", "HTTPConnect=0", "AuthRequired=1"]) {
      expect(ini).toContain(line);
    }
    const script = startVncScript("ultra", "C:\\Windows\\Temp\\dt-vnc\\winvnc.exe", "DHDVNCtest", "Abcd1234");
    expect(script.indexOf("ultravnc.ini")).toBeLessThan(script.indexOf("New-Service"));
    expect(script).not.toContain("-inifile");
  });

  it("cleanup removes service, task, processes, firewall rule, registry changes and temp folder", () => {
    const script = vncCleanupScript("DHDVNCtest");
    for (const needle of [
      "sc.exe stop $n",
      "sc.exe delete $n",
      "Unregister-ScheduledTask",
      "Stop-Process -Id $_.ProcessId -Force",
      "Remove-NetFirewallRule",
      "reg.exe import $backup",
      "tightvnc-created-",
      "DarkHelpDesk-VNC",
      "VNC_CLEANUP_OK",
    ]) {
      expect(script, needle).toContain(needle);
    }
    expect(vncCleanupScript(null)).toContain("Name LIKE 'DHDVNC%'");
    expect(script).not.toContain("Remove-Item -Recurse -Force $remoteDir");
  });
});

interface VncHarness {
  manager: VncSessionManager;
  primary: FakeConn & Client;
  freshScripts: string[];
}

async function vncHarness(options: { attachTimeoutMs?: number; startResult?: FakeResult } = {}): Promise<VncHarness> {
  const { dir } = await makeTempEnv();
  const toolsDir = path.join(dir, "vnc");
  await fs.mkdir(toolsDir, { recursive: true });
  await fs.writeFile(path.join(toolsDir, "tvnserver.exe"), "fake");
  const primary = createFakeConn((script) => {
    if (script.includes("New-Service")) return options.startResult ?? { stdout: "VNC_READY\r\n" };
    if (script.includes("dt-mon") && script.includes("Register-ScheduledTask")) return { stdout: "\\\\.\\DISPLAY1|0|0|1920|1080|1\r\n" };
    if (script.includes("GetTempPath") && script.includes("Write-Output")) return { stdout: "C:\\Users\\alex\\AppData\\Local\\Temp\\DarkHelpDesk-VNC\r\n" };
    if (script.includes("CACHE_HIT") || script.includes("Get-FileHash")) return { stdout: "CACHE_MISS\r\n" };
    return { stdout: "" };
  });
  const freshScripts: string[] = [];
  const ssh = {
    connect: async () => ({ conn: primary, route: "lab" as SshRouteId, endpointHost: "10.241.0.10", endpointPort: 22 }),
    withSsh: async <T>(_host: FriendHost, fn: (conn: Client, route: SshRouteId) => Promise<T>) => {
      const fresh = createFakeConn((script) => {
        freshScripts.push(script);
        return { stdout: "VNC_CLEANUP_OK" };
      });
      return fn(fresh, "lab");
    },
  } as unknown as SshGateway;
  return { manager: new VncSessionManager(ssh, toolsDir, { attachTimeoutMs: options.attachTimeoutMs }), primary, freshScripts };
}

const isCleanup = (script: string) => script.includes("VNC_CLEANUP_OK");

describe("VNC session cleanup is guaranteed", () => {
  it("sweeps leftovers before uploading, and cleans up on stop", async () => {
    const { manager, primary } = await vncHarness();
    const session = await manager.start(host);
    const cleanup = primary.scripts.find((script) => isCleanup(script));
    expect(cleanup).toBeTruthy();
    expect(cleanup).toContain("Name LIKE 'DHDVNC%'");
    expect(session.monitors).toHaveLength(1);
    manager.markAttached(session.id);
    await manager.stop(session.id);
    expect(isCleanup(primary.scripts.at(-1)!)).toBe(true);
    expect(primary.scripts.at(-1)).toContain(session.serviceName);
    expect(primary.ended).toBe(true);
    expect(manager.list()).toHaveLength(0);
  });

  it("cleans up when the start script fails", async () => {
    const { manager, primary } = await vncHarness({ startResult: { stderr: "Temporary VNC service did not bind", code: 1 } });
    await expect(manager.start(host)).rejects.toThrow(/did not bind/);
    expect(isCleanup(primary.scripts.at(-1)!)).toBe(true);
    expect(primary.ended).toBe(true);
  });

  it("cleans up over a fresh SSH session when the original connection drops", async () => {
    const { manager, primary, freshScripts } = await vncHarness();
    const session = await manager.start(host);
    manager.markAttached(session.id);
    primary.end();
    await wait(200);
    expect(manager.list()).toHaveLength(0);
    expect(freshScripts.some(isCleanup)).toBe(true);
    expect(freshScripts.find(isCleanup)).toContain(session.serviceName);
  });

  it("stops a session nobody attached to", async () => {
    const { manager, primary } = await vncHarness({ attachTimeoutMs: 40 });
    await manager.start(host);
    await wait(120);
    expect(manager.list()).toHaveLength(0);
    expect(isCleanup(primary.scripts.at(-1)!)).toBe(true);
  });

  it("keeps an attached session alive past the attach window", async () => {
    const { manager } = await vncHarness({ attachTimeoutMs: 40 });
    const session = await manager.start(host);
    manager.markAttached(session.id);
    await wait(100);
    expect(manager.list()).toHaveLength(1);
    await manager.stopAll();
  });
});

describe("remote command timeouts", () => {
  it("rejects and closes the channel when a remote command hangs", async () => {
    const conn = createFakeConn(() => "hang");
    await expect(execCommand(conn, "powershell.exe -EncodedCommand AA==", { timeoutMs: 30 })).rejects.toThrow(/timed out/);
  });

  it("rejects instead of throwing when the connection is already closed", async () => {
    const conn = createFakeConn();
    conn.end();
    await expect(execCommand(conn, "echo hi")).rejects.toThrow(/Not connected/);
  });
});

describe("screenshot cleanup on disconnect", () => {
  it("retries cleanup on a fresh SSH session when the first connection dies mid-capture", async () => {
    const { ctx } = await makeTempEnv();
    const fresh: string[] = [];
    let call = 0;
    const ssh = {
      withSsh: async <T>(_host: FriendHost, fn: (conn: Client, route: SshRouteId) => Promise<T>) => {
        call += 1;
        if (call === 1) {
          const conn = createFakeConn((script) => {
            if (script.includes("Register-ScheduledTask")) {
              setTimeout(() => conn.end(), 20);
              return "hang";
            }
            return { stdout: "" };
          });
          return fn(conn, "lab");
        }
        const conn = createFakeConn((script) => {
          fresh.push(script);
          return { stdout: "" };
        });
        return fn(conn, "lab");
      },
    } as unknown as SshGateway;
    const { done } = startScreenshotCapture(host, ctx.jobs, ctx.archives, ctx.liveLog, ssh);
    const job = await Promise.race([done, wait(5000).then(() => null)]);
    expect(job?.state).toBe("failed");
    expect(fresh.some((script) => script.includes("Unregister-ScheduledTask") && script.includes("dt-cap"))).toBe(true);
  });
});
