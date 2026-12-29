import { describe, expect, it } from "vitest";
import {
  encodePowerShell,
  HostChannelPool,
  ORPHAN_REAPER_SCRIPT,
  POWERSHELL_DIRECT_B64_LIMIT,
  powershellCommand,
  SSH_LONG_SLOTS,
  SSH_NORMAL_SLOTS,
  SSH_PRIORITY_SLOTS,
  SSH_QUICK_SLOTS,
  SSH_QUICK_WAIT_MS,
  SSH_RECOVERY_SLOTS,
} from "../server/src/ssh/client.js";
import { parseReapedCount, shouldTriggerOrphanReaper } from "../server/src/ssh/reaper.js";
import { ChannelWaitTimeoutError } from "../server/src/ssh/channel-pool.js";

describe("Session-0 PowerShell SFTP -File transport", () => {
  it("runs short scripts with direct -InputFormat None -EncodedCommand and a DHD run marker", () => {
    const remote = powershellCommand("Write-Output 'short'");
    expect(encodePowerShell("Write-Output 'short'").length).toBeLessThanOrEqual(POWERSHELL_DIRECT_B64_LIMIT);
    expect(remote.stdin).toBeUndefined();
    expect(remote.remoteFile).toBeUndefined();
    expect(remote.runId).toMatch(/^DHD-/);
    expect(remote.command).toContain(`title ${remote.runId}`);
    expect(remote.command).toContain("-InputFormat None");
    expect(remote.command).toContain("-NoProfile");
    expect(remote.command).toContain("-NonInteractive");
    expect(remote.command).toContain("-ExecutionPolicy Bypass");
    expect(remote.command).toContain("-OutputFormat Text");
    expect(remote.command).toContain("-EncodedCommand");
    expect(remote.command).not.toContain("ReadToEnd");
  });

  it("uploads oversized scripts as a unique temp .ps1 and launches -File", () => {
    const oversized = `Write-Output '${"Q".repeat(4000)}'`;
    const encoded = encodePowerShell(oversized);
    expect(encoded.length).toBeGreaterThan(POWERSHELL_DIRECT_B64_LIMIT);
    const remote = powershellCommand(oversized);
    expect(remote.stdin).toBeUndefined();
    expect(remote.remoteFile).toBe(true);
    expect(remote.scriptBody).toBe(oversized);
    expect(remote.runId).toMatch(/^DHD-/);
    expect(remote.command).toContain("-File");
    expect(remote.command).toContain(`${remote.runId}.ps1`);
    expect(remote.command).toContain("-InputFormat None");
    expect(remote.command).not.toContain("-EncodedCommand");
  });
});

describe("8-channel per-connection SSH pool", () => {
  it("caps quick polls at 2 slots, reserves 1 recovery slot, and allows 5 long-lived slots", async () => {
    expect(SSH_QUICK_SLOTS).toBe(2);
    expect(SSH_RECOVERY_SLOTS).toBe(1);
    expect(SSH_LONG_SLOTS).toBe(5);
    expect(SSH_NORMAL_SLOTS).toBe(2);
    expect(SSH_PRIORITY_SLOTS).toBe(5);
    const pool = new HostChannelPool();
    const releaseA = await pool.acquire("ssh-1", "quick");
    const releaseB = await pool.acquire("ssh-1", "quick");
    expect(pool.snapshot("ssh-1")).toMatchObject({ quick: 2, recovery: 0, long: 0 });

    let thirdQuickStarted = false;
    const thirdQuick = pool.acquire("ssh-1", "quick", 40).then(
      (release) => {
        thirdQuickStarted = true;
        return release;
      },
      (err: unknown) => err,
    );
    await Promise.resolve();
    expect(thirdQuickStarted).toBe(false);
    expect(pool.snapshot("ssh-1").waiting).toBe(1);

    const releaseRecovery = await pool.acquire("ssh-1", "recovery");
    const longReleases = [];
    for (let i = 0; i < 5; i += 1) longReleases.push(await pool.acquire("ssh-1", "long"));
    expect(pool.snapshot("ssh-1")).toMatchObject({ quick: 2, recovery: 1, long: 5, total: 8 });
    expect(pool.hasCapacity("ssh-1", "long")).toBe(false);

    const timedOut = await thirdQuick;
    expect(timedOut).toBeInstanceOf(ChannelWaitTimeoutError);
    expect(thirdQuickStarted).toBe(false);

    releaseA();
    const releaseC = await pool.acquire("ssh-1", "quick");
    releaseB();
    releaseC();
    releaseRecovery();
    for (const release of longReleases) release();
    pool.close();
  });

  it("times out long-lived waiters instead of hanging forever", async () => {
    const pool = new HostChannelPool();
    const held = [];
    for (let i = 0; i < SSH_LONG_SLOTS; i += 1) held.push(await pool.acquire("ssh-2", "long"));
    await expect(pool.acquire("ssh-2", "long", 30)).rejects.toBeInstanceOf(ChannelWaitTimeoutError);
    expect(SSH_QUICK_WAIT_MS).toBe(15_000);
    for (const release of held) release();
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
    expect(ORPHAN_REAPER_SCRIPT).toContain("-File");
    expect(ORPHAN_REAPER_SCRIPT).toContain("DHD-");
    expect(ORPHAN_REAPER_SCRIPT).toContain("cmd.exe");
    expect(ORPHAN_REAPER_SCRIPT).toContain("dhd-webrtc");
    expect(ORPHAN_REAPER_SCRIPT).toContain("tvnserver");
    expect(ORPHAN_REAPER_SCRIPT).toContain("DHD_REAPED=");
    expect(ORPHAN_REAPER_SCRIPT).toContain("DHD_OWNED=");
    expect(ORPHAN_REAPER_SCRIPT).toContain("OperationTimeoutSec");
    expect(ORPHAN_REAPER_SCRIPT).toContain("DHD-*.ps1");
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
