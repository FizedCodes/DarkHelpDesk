import { describe, expect, it } from "vitest";
import {
  encodePowerShell,
  HostChannelPool,
  ORPHAN_REAPER_SCRIPT,
  POWERSHELL_DIRECT_B64_LIMIT,
  POWERSHELL_STDIN_LOADER,
  POWERSHELL_STDIN_WATCHDOG_MS,
  powershellCommand,
  SSH_NORMAL_SLOTS,
  SSH_PRIORITY_SLOTS,
} from "../server/src/ssh/client.js";
import { parseReapedCount, shouldTriggerOrphanReaper } from "../server/src/ssh/reaper.js";

describe("Session-0 PowerShell stdin hang fix", () => {
  it("runs short scripts with direct -InputFormat None -EncodedCommand and no ReadToEnd", () => {
    const remote = powershellCommand("Write-Output 'short'");
    expect(encodePowerShell("Write-Output 'short'").length).toBeLessThanOrEqual(POWERSHELL_DIRECT_B64_LIMIT);
    expect(remote.stdin).toBeUndefined();
    expect(remote.command).toContain("-InputFormat None");
    expect(remote.command).toContain("-NoProfile");
    expect(remote.command).toContain("-NonInteractive");
    expect(remote.command).toContain("-ExecutionPolicy Bypass");
    expect(remote.command).toContain("-OutputFormat Text");
    expect(remote.command).toContain("-EncodedCommand");
    expect(remote.command).not.toContain("ReadToEnd");
    expect(POWERSHELL_STDIN_LOADER).not.toContain("ReadToEnd()");
  });

  it("sends oversized scripts as one newline-terminated line with a 5s ReadLine timeout", () => {
    const oversized = `Write-Output '${"Q".repeat(4000)}'`;
    const encoded = encodePowerShell(oversized);
    expect(encoded.length).toBeGreaterThan(POWERSHELL_DIRECT_B64_LIMIT);
    const remote = powershellCommand(oversized);
    expect(remote.stdin).toBe(`${encoded}\n`);
    expect(remote.command).toContain("-EncodedCommand");
    expect(POWERSHELL_STDIN_WATCHDOG_MS).toBe(5000);
    expect(POWERSHELL_STDIN_LOADER).toContain("[Console]::In.ReadLineAsync()");
    expect(POWERSHELL_STDIN_LOADER).toContain("Wait(5000)");
    expect(POWERSHELL_STDIN_LOADER).toContain("exit 124");
    expect(POWERSHELL_STDIN_LOADER).not.toContain("ReadToEnd()");
  });
});

describe("4-channel per-host SSH pool", () => {
  it("caps normal polls at 2 slots and keeps 2 priority slots free for recovery", async () => {
    expect(SSH_NORMAL_SLOTS).toBe(2);
    expect(SSH_PRIORITY_SLOTS).toBe(2);
    const pool = new HostChannelPool();
    const releaseA = await pool.acquire("pc-1", "normal");
    const releaseB = await pool.acquire("pc-1", "normal");
    expect(pool.snapshot("pc-1")).toMatchObject({ normal: 2, priority: 0 });

    let thirdNormalStarted = false;
    const thirdNormal = pool.acquire("pc-1", "normal").then((release) => {
      thirdNormalStarted = true;
      return release;
    });
    await Promise.resolve();
    expect(thirdNormalStarted).toBe(false);
    expect(pool.snapshot("pc-1").waiting).toBe(1);

    const releasePriority = await pool.acquire("pc-1", "priority");
    const releaseReaper = await pool.acquire("pc-1", "priority");
    expect(pool.snapshot("pc-1")).toMatchObject({ normal: 2, priority: 2 });
    expect(thirdNormalStarted).toBe(false);

    let thirdPriorityStarted = false;
    const thirdPriority = pool.acquire("pc-1", "priority").then((release) => {
      thirdPriorityStarted = true;
      return release;
    });
    await Promise.resolve();
    expect(thirdPriorityStarted).toBe(false);

    releaseA();
    const releaseC = await thirdNormal;
    expect(thirdNormalStarted).toBe(true);
    releaseB();
    releaseC();
    releasePriority();
    const releaseLast = await thirdPriority;
    expect(thirdPriorityStarted).toBe(true);
    releaseReaper();
    releaseLast();
    pool.close();
  });
});

describe("Session-0 orphan PowerShell reaper", () => {
  it("filters Session 0, age over 3 minutes, DarkHelpDesk signature, and excludes $PID", () => {
    expect(ORPHAN_REAPER_SCRIPT).toContain("$PID");
    expect(ORPHAN_REAPER_SCRIPT).toContain("SessionId -ne 0");
    expect(ORPHAN_REAPER_SCRIPT).toContain("AddMinutes(-3)");
    expect(ORPHAN_REAPER_SCRIPT).toContain("-OutputFormat");
    expect(ORPHAN_REAPER_SCRIPT).toContain("-EncodedCommand");
    expect(ORPHAN_REAPER_SCRIPT).toContain("Console");
    expect(ORPHAN_REAPER_SCRIPT).toContain("ReadToEnd");
    expect(ORPHAN_REAPER_SCRIPT).toContain("cmd.exe");
    expect(ORPHAN_REAPER_SCRIPT).toContain("dhd-webrtc");
    expect(ORPHAN_REAPER_SCRIPT).toContain("DHD_REAPED=");
    expect(ORPHAN_REAPER_SCRIPT).not.toMatch(/SessionId -eq 1/);
    expect(parseReapedCount("noise\nDHD_REAPED=4\n")).toBe(4);
    expect(parseReapedCount("DHD_REAPED=0")).toBe(0);
  });

  it("triggers after timeout, reset, or channel-open failure", () => {
    expect(shouldTriggerOrphanReaper(new Error("Remote command timed out after 20000 ms"))).toBe(true);
    expect(shouldTriggerOrphanReaper(new Error("read ECONNRESET"))).toBe(true);
    expect(shouldTriggerOrphanReaper(new Error("(SSH) Channel open failure: open failed"))).toBe(true);
    expect(shouldTriggerOrphanReaper(new Error("Device query returned no data"))).toBe(false);
  });
});
