import { describe, expect, it } from "vitest";
import * as clientGuard from "../client/src/processGuard.js";
import { filterProcesses, formatPercent, formatRate, sortProcesses } from "../client/src/processView.js";
import { isProtectedProcess, PROTECTED_PIDS, PROTECTED_PROCESS_NAMES } from "../server/src/processes/guard.js";
import {
  bytesToMb,
  classifyImpact,
  normalizeCpuPercent,
  normalizeExecutablePath,
  parentFolder,
  parseKillOutput,
  parseProcessOutput,
  PROTECTED_PATH_LABEL,
} from "../server/src/processes/parse.js";
import { killProcessScript, PROCESS_JSON_MARKER, PROCESS_QUERY_SCRIPT } from "../server/src/processes/script.js";

function payload(processes: unknown, gpuAvailable = true, cores = 8): string {
  return `noise line\r\n${PROCESS_JSON_MARKER}${JSON.stringify({ cores, gpuAvailable, elapsedMs: 1010, processes })}\r\n`;
}

describe("process snapshot parser", () => {
  it("normalizes CPU, RAM, GPU, I/O and paths", () => {
    const snapshot = parseProcessOutput(
      payload([
        {
          pid: 4242,
          ppid: 1000,
          name: "Discord.exe",
          path: "c:/Users/Alex/AppData/Local/Discord/app-1.0.9/Discord.exe",
          session: 1,
          cpu: 12.345,
          ws: 314572800,
          io: 2_500_000.4,
          gpu: 7.26,
        },
        { pid: 4, ppid: 0, name: "System", path: "", session: 0, cpu: 0.4, ws: 159744, io: 0, gpu: 0 },
        { pid: 812, ppid: 4, name: "svchost.exe", path: "\\SystemRoot\\System32\\svchost.exe", session: 0, cpu: -3, ws: 1048576, io: null, gpu: null },
        { pid: 999, name: "Game.exe", path: "\\\\?\\D:\\Games\\Game.exe", session: 1, cpu: 180, ws: 2147483648, io: 50 * 1024 * 1024, gpu: 96.4 },
        { pid: "bad", name: "junk" },
      ]),
    );

    expect(snapshot.gpuAvailable).toBe(true);
    expect(snapshot.cores).toBe(8);
    expect(snapshot.processes).toHaveLength(4);

    const game = snapshot.processes[0];
    expect(game).toMatchObject({ pid: 999, cpuPercent: 100, ramMb: 2048, gpuPercent: 96.4, path: "D:\\Games\\Game.exe", folder: "D:\\Games", impact: "high" });

    const discord = snapshot.processes.find((proc) => proc.pid === 4242)!;
    expect(discord).toMatchObject({
      name: "Discord.exe",
      cpuPercent: 12.3,
      ramMb: 300,
      gpuPercent: 7.3,
      ioBytesPerSec: 2_500_000,
      path: "C:\\Users\\Alex\\AppData\\Local\\Discord\\app-1.0.9\\Discord.exe",
      folder: "C:\\Users\\Alex\\AppData\\Local\\Discord\\app-1.0.9",
      impact: "medium",
      isSystem: false,
      isProtected: false,
    });

    const system = snapshot.processes.find((proc) => proc.pid === 4)!;
    expect(system).toMatchObject({ path: null, folder: null, pathLabel: PROTECTED_PATH_LABEL, isProtected: true, isSystem: true, ramMb: 0.2 });

    const svchost = snapshot.processes.find((proc) => proc.pid === 812)!;
    expect(svchost).toMatchObject({ cpuPercent: 0, gpuPercent: 0, ioBytesPerSec: null, path: "C:\\Windows\\System32\\svchost.exe", isSystem: true });
  });

  it("reports GPU as unavailable (N/A) when the PC lacks GPU counters", () => {
    const snapshot = parseProcessOutput(payload([{ pid: 10, name: "app.exe", path: "C:\\app.exe", session: 1, cpu: 1, ws: 0, io: 0, gpu: 55 }], false));
    expect(snapshot.gpuAvailable).toBe(false);
    expect(snapshot.processes[0].gpuPercent).toBeNull();
    expect(snapshot.processes[0].folder).toBe("C:\\");
  });

  it("accepts PowerShell's single-object JSON and rejects missing or broken output", () => {
    const single = parseProcessOutput(payload({ pid: 77, name: "solo.exe", path: null, session: 1, cpu: null, ws: 1024 }));
    expect(single.processes).toHaveLength(1);
    expect(single.processes[0]).toMatchObject({ cpuPercent: null, pathLabel: PROTECTED_PATH_LABEL });
    expect(() => parseProcessOutput("nothing here")).toThrow(/no data/);
    expect(() => parseProcessOutput(`${PROCESS_JSON_MARKER}{not json`)).toThrow(/malformed/);
  });

  it("normalizes Windows image path variants", () => {
    expect(normalizeExecutablePath("\\??\\C:\\Windows\\system32\\csrss.exe")).toBe("C:\\Windows\\system32\\csrss.exe");
    expect(normalizeExecutablePath("%SystemRoot%\\explorer.exe")).toBe("C:\\Windows\\explorer.exe");
    expect(normalizeExecutablePath("System32\\smss.exe")).toBe("C:\\Windows\\System32\\smss.exe");
    expect(normalizeExecutablePath('"C:\\Program Files\\App\\app.exe"')).toBe("C:\\Program Files\\App\\app.exe");
    expect(normalizeExecutablePath("\\Device\\HarddiskVolume3\\Windows\\x.exe")).toBeNull();
    expect(normalizeExecutablePath("")).toBeNull();
    expect(normalizeExecutablePath(null)).toBeNull();
    expect(parentFolder("C:\\Windows\\System32\\svchost.exe")).toBe("C:\\Windows\\System32");
    expect(parentFolder(null)).toBeNull();
  });

  it("clamps CPU and converts RAM", () => {
    expect(normalizeCpuPercent(250)).toBe(100);
    expect(normalizeCpuPercent(-1)).toBe(0);
    expect(normalizeCpuPercent("3.14159")).toBe(3.1);
    expect(normalizeCpuPercent(null)).toBeNull();
    expect(bytesToMb(1536 * 1024)).toBe(1.5);
    expect(bytesToMb(-5)).toBe(0);
    expect(classifyImpact(0.2, null, 1000)).toBe("low");
    expect(classifyImpact(6, 0, 0)).toBe("medium");
    expect(classifyImpact(1, 45, 0)).toBe("high");
    expect(classifyImpact(1, 0, 25 * 1024 * 1024)).toBe("high");
    const idle = parseProcessOutput(payload([{ pid: 0, name: "System Idle Process", path: "", session: 0, cpu: 93, ws: 8192 }])).processes[0];
    expect(idle).toMatchObject({ cpuPercent: 93, impact: "low", isProtected: true });
  });

  it("query script normalizes CPU by logical cores and samples GPU engines silently", () => {
    expect(PROCESS_QUERY_SCRIPT).toContain("[Environment]::ProcessorCount");
    expect(PROCESS_QUERY_SCRIPT).toContain("($elapsedMs * $cores)");
    expect(PROCESS_QUERY_SCRIPT).not.toContain("Get-Counter");
    expect(PROCESS_QUERY_SCRIPT).toContain("Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine");
    expect(PROCESS_QUERY_SCRIPT).toContain("-OperationTimeoutSec 3");
    expect(PROCESS_QUERY_SCRIPT).not.toContain("System.Threading.Timer");
    expect(PROCESS_QUERY_SCRIPT).not.toContain("[Environment]::Exit(124)");
    expect(PROCESS_QUERY_SCRIPT).not.toMatch(/ScheduledTask|Start-Process|Stop-Process/);
  });
});

describe("process table search, filter and sort", () => {
  const snapshot = parseProcessOutput(
    payload([
      { pid: 10, name: "chrome.exe", path: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", session: 1, cpu: 4, ws: 500 * 1048576, gpu: 2 },
      { pid: 20, name: "svchost.exe", path: "C:\\Windows\\System32\\svchost.exe", session: 0, cpu: 9, ws: 20 * 1048576, gpu: 0 },
      { pid: 30, name: "Bloat.exe", path: "C:\\Users\\Alex\\AppData\\Local\\Bloat\\Bloat.exe", session: 1, cpu: 1, ws: 900 * 1048576, gpu: 30 },
      { pid: 4, name: "System", path: "", session: 0, cpu: 0.1, ws: 1048576, gpu: 0 },
    ]),
  );

  it("hides Windows background noise in User Apps Only", () => {
    expect(filterProcesses(snapshot.processes, "", "user").map((p) => p.pid).sort()).toEqual([10, 30]);
    expect(filterProcesses(snapshot.processes, "", "all")).toHaveLength(4);
  });

  it("searches by name, PID, or path", () => {
    expect(filterProcesses(snapshot.processes, "CHROME", "all").map((p) => p.pid)).toEqual([10]);
    expect(filterProcesses(snapshot.processes, "30", "all").map((p) => p.pid)).toEqual([30]);
    expect(filterProcesses(snapshot.processes, "appdata\\local", "all").map((p) => p.pid)).toEqual([30]);
  });

  it("sorts by CPU, RAM, GPU and name", () => {
    expect(sortProcesses(snapshot.processes, "cpu", "desc").map((p) => p.pid)).toEqual([20, 10, 30, 4]);
    expect(sortProcesses(snapshot.processes, "ram", "desc")[0].pid).toBe(30);
    expect(sortProcesses(snapshot.processes, "gpu", "desc")[0].pid).toBe(30);
    expect(sortProcesses(snapshot.processes, "name", "asc").map((p) => p.name)).toEqual(["Bloat.exe", "chrome.exe", "svchost.exe", "System"]);
    expect(formatPercent(null)).toBe("N/A");
    expect(formatRate(3 * 1048576)).toBe("3.0 MB/s");
  });
});

describe("protected process guardrails", () => {
  it("blocks critical OS and remote-access processes regardless of case or .exe", () => {
    for (const name of ["System", "Idle", "smss.exe", "CSRSS.EXE", "wininit", "services.exe", "lsass.exe", "winlogon.exe", "sshd.exe", "ZeroTier-One_x64.exe", "zerotier-one.exe", "tailscaled.exe"]) {
      expect(isProtectedProcess(name), name).toBe(true);
      expect(clientGuard.isProtectedProcess(name), `client ${name}`).toBe(true);
    }
    expect(isProtectedProcess("anything", 0)).toBe(true);
    expect(isProtectedProcess("anything", 4)).toBe(true);
    expect(isProtectedProcess("chrome.exe", 1234)).toBe(false);
    expect(isProtectedProcess("sshd-helper.exe")).toBe(false);
  });

  it("keeps the client and server lists identical", () => {
    expect([...clientGuard.PROTECTED_PROCESS_NAMES]).toEqual([...PROTECTED_PROCESS_NAMES]);
    expect([...clientGuard.PROTECTED_PIDS]).toEqual([...PROTECTED_PIDS]);
  });

  it("kill script re-checks the guard, name, SSH ancestry and tree on the PC", () => {
    const script = killProcessScript({ pid: 1234, tree: true, expectedName: "Chrome.exe" });
    for (const name of PROTECTED_PROCESS_NAMES) expect(script).toContain(`'${name}'`);
    expect(script).toContain("$targetPid = 1234");
    expect(script).toContain("$tree = $true");
    expect(script).toContain("$expected = 'chrome'");
    expect(script).toContain("Lab SSH session");
    expect(script).toContain("Stop-Process -Id $v -Force");
    expect(script).toContain("taskkill.exe /F /PID $v");
    expect(killProcessScript({ pid: 55, tree: false })).toContain("$tree = $false");
    expect(() => killProcessScript({ pid: -1, tree: false })).toThrow();
    expect(() => killProcessScript({ pid: 1.5, tree: false })).toThrow();
  });

  it("parses kill outcomes", () => {
    expect(parseKillOutput("DHD_KILL=OK|3")).toEqual({ status: "ok", killed: 3 });
    expect(parseKillOutput("x\nDHD_KILL=NOTFOUND")).toEqual({ status: "notfound" });
    expect(parseKillOutput("DHD_KILL=MISMATCH|notepad.exe")).toEqual({ status: "mismatch", actualName: "notepad.exe" });
    expect(parseKillOutput("DHD_KILL=BLOCKED|sshd.exe (child of x)")).toEqual({ status: "blocked", reason: "sshd.exe (child of x)" });
    expect(parseKillOutput("DHD_KILL=FAILED|Access denied")).toEqual({ status: "failed", reason: "Access denied" });
    expect(parseKillOutput("garbage").status).toBe("failed");
  });
});
