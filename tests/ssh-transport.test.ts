import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Server, utils, type Connection } from "ssh2";
import { visibleCleanup, visibleOrchestrator } from "../server/src/actions/runner.js";
import { DIAGNOSTIC_SCRIPT } from "../server/src/diagnostics/script.js";
import { killProcessScript, LOAD_QUERY_SCRIPT, PROCESS_QUERY_SCRIPT } from "../server/src/processes/script.js";
import { interactiveMonitorScript, MONITOR_QUERY_SCRIPT, monitorCleanupScript } from "../server/src/remote/monitors.js";
import { INSPECT_SCRIPT } from "../server/src/remote/network.js";
import { bloatCheckScript, folderScanScript, scanCommand } from "../server/src/remote/scan.js";
import { GATEWAY_SCRIPT } from "../server/src/remote/tunnels.js";
import { startVncScript, vncCleanupScript } from "../server/src/remote/vnc.js";
import { captureCleanupScript, captureOrchestratorScript } from "../server/src/screenshots/script.js";
import {
  CMD_EXE_MAX_COMMAND_LINE,
  connectSsh,
  decodeRemotePowerShell,
  encodePowerShell,
  execCommand,
  execStream,
  MAX_REMOTE_COMMAND_LENGTH,
  openForward,
  POWERSHELL_DIRECT_B64_LIMIT,
  powershellCommand,
  wrapPowerShellWatchdog,
  DEFAULT_POWERSHELL_WATCHDOG_MS,
  SshError,
} from "../server/src/ssh/client.js";
import { createFakeConn } from "./fake-ssh.js";

const REMOTE_SCRIPTS: Record<string, string> = {
  screenshotCapture: captureOrchestratorScript("DHDCap1"),
  screenshotCaptureJpeg: captureOrchestratorScript("DHDCap1", { jpeg: true, pollMs: 250 }),
  screenshotCleanup: captureCleanupScript("DHDCap1"),
  monitorProbe: interactiveMonitorScript("DHDMon1"),
  monitorCleanup: monitorCleanupScript("DHDMon1"),
  monitorQuery: MONITOR_QUERY_SCRIPT,
  visibleFix: visibleOrchestrator("DHDAct1", "Write-Host 'hi'\nipconfig /flushdns\n".repeat(400)),
  visibleCleanup: visibleCleanup("DHDAct1"),
  vncStartTight: startVncScript("tight", "C:\\Windows\\Temp\\dt-vnc\\tvnserver.exe", "DHDVNCabc", "Abcd1234"),
  vncStartUltra: startVncScript("ultra", "C:\\Windows\\Temp\\dt-vnc\\winvnc.exe", "DHDVNCabc", "Abcd1234"),
  vncCleanup: vncCleanupScript("DHDVNCabc"),
  vncSweep: vncCleanupScript(null),
  networkInspect: INSPECT_SCRIPT,
  lanGateway: GATEWAY_SCRIPT,
  processQuery: PROCESS_QUERY_SCRIPT,
  processLoad: LOAD_QUERY_SCRIPT,
  processKill: killProcessScript({ pid: 1234, tree: true, expectedName: "chrome.exe" }),
  silentScan: DIAGNOSTIC_SCRIPT,
  treeSize: folderScanScript("C:\\Users"),
  bloatCheck: bloatCheckScript(),
};

describe("universal PowerShell self-exit watchdog", () => {
  it("leaves scripts unchanged and relies on the Node-side exec timeout", () => {
    expect(DEFAULT_POWERSHELL_WATCHDOG_MS).toBe(65_000);
    const wrapped = wrapPowerShellWatchdog("Write-Output 1");
    expect(wrapped).toBe("Write-Output 1");
    expect(wrapped).not.toContain("System.Threading.Timer");
    expect(decodeRemotePowerShell(powershellCommand("Write-Output 1"))).toBe(wrapped);
  });

  it("keeps a leading param() block first and does not inject a timer", () => {
    const wrapped = wrapPowerShellWatchdog("param([string]$Name)\nWrite-Output $Name", 310_000);
    expect(wrapped.startsWith("param([string]$Name)")).toBe(true);
    expect(wrapped).not.toContain("System.Threading.Timer");
    expect(decodeRemotePowerShell(powershellCommand("Write-Output scan", { watchdogMs: 610_000 }))).toBe("Write-Output scan");
    expect(decodeRemotePowerShell(scanCommand("Write-Output scan"))).toContain("Write-Output scan");
  });
});

describe("remote PowerShell transport vs cmd.exe's 8,191-character limit", () => {
  it("the old -EncodedCommand transport really overflowed for the big scripts (regression evidence)", () => {
    const oldLength = (script: string) => `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShell(script)}`.length;
    expect(oldLength(REMOTE_SCRIPTS.vncStartTight)).toBeGreaterThan(CMD_EXE_MAX_COMMAND_LINE);
    expect(oldLength(REMOTE_SCRIPTS.silentScan)).toBeGreaterThan(CMD_EXE_MAX_COMMAND_LINE);
  });

  it.each(Object.entries(REMOTE_SCRIPTS))("%s: stays within cmd.exe limits and delivers the script intact", (_name, script) => {
    const remote = powershellCommand(script);
    const encoded = encodePowerShell(script);
    expect(remote.command.length).toBeLessThanOrEqual(MAX_REMOTE_COMMAND_LENGTH);
    expect(decodeRemotePowerShell(remote)).toContain(script);
    expect(decodeRemotePowerShell(remote)).not.toContain("System.Threading.Timer");
    if (encoded.length <= POWERSHELL_DIRECT_B64_LIMIT) {
      expect(remote.stdin).toBeUndefined();
      expect(remote.command).toContain("-InputFormat None");
      expect(remote.command).toContain(encoded);
    } else {
      expect(remote.command.length).toBeLessThan(1500);
      expect(remote.command).not.toContain(encoded);
      expect(remote.remoteFile).toBe(true);
      expect(remote.scriptBody).toContain(script);
      expect(remote.command).toContain("-File");
    }
  });

  it("uploads oversized scripts over SFTP and launches them with -File", () => {
    const huge = `$x = @'\n${"A".repeat(50_000)}\n'@\nWrite-Output $x.Length`;
    const small = powershellCommand("Write-Output 1");
    const big = powershellCommand(huge);
    expect(small.stdin).toBeUndefined();
    expect(small.command).toContain("-InputFormat None");
    expect(big.command).not.toBe(small.command);
    expect(big.command.length).toBeLessThan(CMD_EXE_MAX_COMMAND_LINE);
    expect(big.remoteFile).toBe(true);
    expect(big.scriptBody).toContain(huge);
    expect(scanCommand(huge).remoteFile).toBe(true);
  });

  it("tags short commands with a DHD run id and never uses the stdin loader", () => {
    const short = powershellCommand("Write-Output 1");
    expect(short.command).toMatch(
      /^cmd\.exe \/c "title DHD-[A-Za-z0-9]+&& powershell\.exe -InputFormat None -NoProfile -NonInteractive -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand [A-Za-z0-9+/=]+"$/,
    );
    expect(short.command).not.toMatch(/-WindowStyle/i);
    const huge = powershellCommand(`Write-Output '${"Z".repeat(4000)}'`);
    expect(huge.command).toMatch(
      /^powershell\.exe -NoProfile -NonInteractive -InputFormat None -ExecutionPolicy Bypass -File %TEMP%\\dhd\\DHD-[A-Za-z0-9]+\.ps1$/,
    );
    expect(huge.stdin).toBeUndefined();
  });

  it("execCommand uploads oversized scripts over SFTP, deletes the temp file, and refuses an over-long command line", async () => {
    const conn = createFakeConn((script) => ({ stdout: script.includes("hello") ? "ok" : "?" }));
    const result = await execCommand(conn, powershellCommand(`Write-Output 'hello'\n${"# pad\n".repeat(5000)}`));
    expect(result).toMatchObject({ stdout: "ok", code: 0 });
    expect(conn.commands.some((command) => command.includes("-File") && command.length < 1500)).toBe(true);
    expect([...conn.files.keys()].some((key) => key.includes("DHD-") && key.endsWith(".ps1"))).toBe(false);

    await expect(execCommand(conn, `echo ${"x".repeat(MAX_REMOTE_COMMAND_LENGTH)}`)).rejects.toThrow(/cmd\.exe allows 8191/);
  });

  it("execStream also sends EOF so plain commands do not hang waiting on stdin", async () => {
    const conn = createFakeConn(() => ({ stdout: "a\nb\n", code: 3 }));
    const lines: string[] = [];
    const { code } = await execStream(conn, powershellCommand(DIAGNOSTIC_SCRIPT), (line) => lines.push(line));
    expect(code).toBe(3);
    expect(lines).toEqual(["a", "b"]);
    expect(conn.scripts.some((script) => script.includes(DIAGNOSTIC_SCRIPT))).toBe(true);
    expect(conn.scripts.every((script) => !script.includes("System.Threading.Timer"))).toBe(true);
  });
});

const pwsh = ["pwsh", "/tmp/pwsh/pwsh"].find((bin) => spawnSync(bin, ["-NoProfile", "-Command", "exit 0"]).status === 0);

describe.skipIf(!pwsh)("SFTP -File transport against a real PowerShell", () => {
  const run = (script: string) => {
    const remote = powershellCommand(script);
    if (remote.remoteFile && remote.scriptBody) {
      const dir = mkdtempSync(path.join(os.tmpdir(), "dhd-ps-"));
      const file = path.join(dir, `${remote.runId}.ps1`);
      writeFileSync(file, remote.scriptBody, "utf8");
      return spawnSync(pwsh as string, ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-ExecutionPolicy", "Bypass", "-File", file], {
        encoding: "utf8",
      });
    }
    const encoded = remote.command.match(/-EncodedCommand ([A-Za-z0-9+/=]+)/)?.[1];
    return spawnSync(pwsh as string, ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-EncodedCommand", encoded ?? ""], {
      encoding: "utf8",
    });
  };

  it("runs multi-line scripts (here-strings, else on its own line, unicode) and preserves exit codes", () => {
    const ok = run(`$m = @'\nline1\nline2\n'@\nif ($false) { 'no' }\nelse { "else-ok $($m.Split([char]10).Count) ✓" }`);
    expect(ok.status).toBe(0);
    expect(ok.stdout.trim()).toBe("else-ok 2 ✓");
    expect(run("Write-Output before\nexit 7").status).toBe(7);
    const thrown = run("Write-Output before\nthrow 'boom'");
    expect(thrown.status).toBe(1);
    expect(thrown.stdout.trim()).toBe("before");
    expect(thrown.stderr).not.toContain("CLIXML");
    expect(run(`$x='${"B".repeat(60_000)}'\nWrite-Output $x.Length`).stdout.trim()).toBe("60000");
  });
});

describe("ssh2 errors after connect never crash the process", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  async function startServer(onSession: (client: Connection) => void): Promise<number> {
    const hostKey = utils.generateKeyPairSync("ed25519").private;
    const server = new Server({ hostKeys: [hostKey] }, (client) => {
      client.on("error", () => undefined);
      client.on("authentication", (ctx) => ctx.accept());
      client.on("ready", () => onSession(client));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => server.close());
    return (server.address() as net.AddressInfo).port;
  }

  const userKey = Buffer.from(utils.generateKeyPairSync("ed25519").private);
  const target = (port: number) => ({ host: "127.0.0.1", port, username: "friend" });

  function trapUncaught(): { errors: unknown[] } {
    const caught = { errors: [] as unknown[] };
    const onError = (err: unknown) => caught.errors.push(err);
    process.on("uncaughtException", onError);
    process.on("unhandledRejection", onError);
    cleanups.push(() => {
      process.off("uncaughtException", onError);
      process.off("unhandledRejection", onError);
    });
    return caught;
  }

  it("logs an 'error' emitted after ready instead of throwing, and ends only that connection", async () => {
    const caught = trapUncaught();
    const port = await startServer(() => undefined);
    const sessionErrors: string[] = [];
    const conn = await connectSsh(target(port), userKey, 5000, { onSessionError: (err) => sessionErrors.push(err.message) });
    const closed = new Promise<void>((resolve) => conn.once("close", () => resolve()));

    expect(() => conn.emit("error", new Error("Keepalive timeout"))).not.toThrow();
    await closed;
    expect(sessionErrors).toEqual(["Keepalive timeout"]);
    await expect(execCommand(conn, "echo hi")).rejects.toBeInstanceOf(SshError);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(caught.errors).toEqual([]);
  });

  it("survives the friend PC vanishing mid-session (socket reset) with an exec in flight", async () => {
    const caught = trapUncaught();
    let serverSide: Connection | undefined;
    const port = await startServer((client) => {
      serverSide = client;
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", () => {
          // Accept the channel, then drop the TCP connection without replying.
          const sock = (client as unknown as { _sock: net.Socket })._sock;
          setTimeout(() => sock.destroy(), 30);
        });
      });
    });
    const conn = await connectSsh(target(port), userKey, 5000, { onSessionError: () => undefined });
    await expect(execCommand(conn, powershellCommand("Start-Sleep 60"), { timeoutMs: 5000 })).rejects.toBeInstanceOf(SshError);
    expect(serverSide).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(caught.errors).toEqual([]);
  });

  it("rejects one tunnel (not the process) when the remote refuses the forwarded channel", async () => {
    const caught = trapUncaught();
    const port = await startServer((client) => {
      client.on("tcpip", (_accept, reject) => reject());
    });
    const conn = await connectSsh(target(port), userKey, 5000);
    cleanups.push(() => conn.end());
    await expect(openForward(conn, "127.0.0.1", 5900)).rejects.toBeInstanceOf(SshError);

    conn.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(openForward(conn, "127.0.0.1", 5900)).rejects.toBeInstanceOf(SshError);
    expect(caught.errors).toEqual([]);
  });

  it("still rejects cleanly when the connection cannot be established", async () => {
    const closedPort = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as net.AddressInfo;
        probe.close(() => resolve(port));
      });
    });
    await expect(connectSsh(target(closedPort), userKey, 2000)).rejects.toBeInstanceOf(SshError);
  });
});
