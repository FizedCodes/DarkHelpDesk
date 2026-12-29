import fs from "node:fs/promises";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveLog } from "../server/src/logs/live.js";
import { DEVICE_JSON_MARKER, DEVICE_QUERY_SCRIPT, parseDeviceOutput, sessionLockedFromSignals } from "../server/src/hosts/device.js";
import { monitorOrphanSweepScript } from "../server/src/remote/vnc.js";
import { webrtcOrphanCleanupScript } from "../server/src/remote/webrtc.js";
import {
  POWERSHELL_STDIN_LOADER,
  POWERSHELL_STDIN_WATCHDOG_MS,
  powershellWatchdogMs,
} from "../server/src/ssh/client.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("audit leak and reliability fixes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads oversized stdin with a 5s timeout and no PowerShell timer ScriptBlock", () => {
    expect(POWERSHELL_STDIN_WATCHDOG_MS).toBe(5_000);
    expect(POWERSHELL_STDIN_LOADER).toContain("$ProgressPreference = 'SilentlyContinue'");
    expect(POWERSHELL_STDIN_LOADER).toContain("ReadLineAsync()");
    expect(POWERSHELL_STDIN_LOADER).toContain("Wait(5000)");
    expect(POWERSHELL_STDIN_LOADER).not.toContain("ReadToEnd()");
    expect(POWERSHELL_STDIN_LOADER).not.toContain("System.Threading.Timer");
    expect(POWERSHELL_STDIN_LOADER).not.toContain("Register-ObjectEvent");
  });

  it("extends PowerShell watchdogs past long SSH timeouts", () => {
    expect(powershellWatchdogMs(60_000)).toBe(65_000);
    expect(powershellWatchdogMs(90_000)).toBe(100_000);
    expect(powershellWatchdogMs(3_780_000)).toBe(3_790_000);
  });

  it("keeps LiveLog appending after a transient Windows file lock", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dhd-livelog-"));
    const live = new LiveLog(dir);
    const original = fs.appendFile.bind(fs);
    const spy = vi.spyOn(fs, "appendFile").mockImplementationOnce(async () => {
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    });
    await expect(live.append("first")).rejects.toThrow(/EBUSY/);
    spy.mockImplementation(original);
    await live.append("second");
    expect(await live.readTail()).toContain("second");
  });

  it("sweeps leftover WebRTC tasks, streamer processes, and firewall rules", () => {
    const orphans = webrtcOrphanCleanupScript();
    expect(orphans).toContain("Unregister-ScheduledTask");
    expect(orphans).toContain("dhd-webrtc");
    expect(orphans).toContain("DarkHelpDesk-WebRTC-*");
    expect(orphans).not.toContain("name=all");
  });

  it("sweeps leftover monitor query tasks", () => {
    expect(monitorOrphanSweepScript()).toContain("DarkHelpDesk-Mon-*");
  });

  it("parses lock and lid fields from the device query", () => {
    expect(DEVICE_QUERY_SCRIPT).toContain("LogonUI");
    expect(DEVICE_QUERY_SCRIPT).not.toContain("LockApp");
    const parsed = parseDeviceOutput(
      `${DEVICE_JSON_MARKER}${JSON.stringify({
        kind: "Laptop",
        chassisTypes: [10],
        battery: { present: true, percent: 50, charging: false, pluggedIn: false, status: "1" },
        locked: true,
        lidClosed: true,
        displayOff: true,
        sampledAt: "2026-12-28T00:00:00.000Z",
      })}`,
    );
    expect(parsed.locked).toBe(true);
    expect(parsed.lidClosed).toBe(true);
    expect(parsed.displayOff).toBe(true);
  });

  it("does not treat a dormant LockApp.exe without LogonUI as locked", () => {
    expect(sessionLockedFromSignals({ lockApp: true, logonUI: false })).toBe(false);
    expect(sessionLockedFromSignals({ lockApp: true, logonUI: true })).toBe(true);
    expect(sessionLockedFromSignals({ lockApp: false, logonUI: false, sessionLocked: false })).toBe(false);
    expect(DEVICE_QUERY_SCRIPT).toContain("LogonUI");
    expect(DEVICE_QUERY_SCRIPT).not.toMatch(/Get-Process -Name LogonUI,LockApp/);
  });

  it("covers the remaining UI, proxy, streamer, and encoder guards", async () => {
    const bridge = await readFile(path.join(root, "server/src/remote/webrtc-bridge.ts"), "utf8");
    const proxy = await readFile(path.join(root, "server/src/remote/proxy.ts"), "utf8");
    const tunnels = await readFile(path.join(root, "server/src/remote/tunnels.ts"), "utf8");
    const webrtc = await readFile(path.join(root, "server/src/remote/webrtc.ts"), "utf8");
    const vnc = await readFile(path.join(root, "server/src/remote/vnc.ts"), "utf8");
    const runner = await readFile(path.join(root, "server/src/actions/runner.ts"), "utf8");
    const mini = await readFile(path.join(root, "client/src/components/DesktopMiniPlayer.tsx"), "utf8");
    const term = await readFile(path.join(root, "client/src/components/TerminalPane.tsx"), "utf8");
    const drawer = await readFile(path.join(root, "client/src/components/LogDrawer.tsx"), "utf8");
    const desktop = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const fleet = await readFile(path.join(root, "client/src/pages/FleetPage.tsx"), "utf8");
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    const writer = await readFile(path.join(root, "streamer/internal/session/writer.go"), "utf8");
    const protocol = await readFile(path.join(root, "streamer/internal/protocol/protocol.go"), "utf8");
    const hw = await readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    const d3d = await readFile(path.join(root, "streamer/internal/encode/d3d_windows.go"), "utf8");
    const dxgi = await readFile(path.join(root, "streamer/internal/capture/dxgi_windows.go"), "utf8");
    const wasapi = await readFile(path.join(root, "streamer/internal/audio/wasapi_windows.go"), "utf8");

    expect(bridge).toContain("socket.send(chunk, () => maybeResumeStream())");
    expect(bridge).toContain("bufferedAmountLowThreshold");
    expect(bridge).toContain("if (closed) return");
    expect(bridge).toContain("markDetached");
    expect(proxy).toContain("reqTimer = setTimeout");
    expect(proxy).toContain("Upstream tunnel request timed out");
    expect(proxy).not.toContain("upstream.setTimeout");
    expect(proxy).toContain('upstream.on("close", close)');
    expect(tunnels).toContain("SSH connection closed before the tunnel was ready");
    expect(webrtc).toContain("markDetached");
    expect(webrtc).toContain("powershellWatchdogMs(START_TIMEOUT_MS)");
    expect(vnc).toContain("powershellWatchdogMs(START_TIMEOUT_MS)");
    expect(vnc).toContain("retry.ssh");
    expect(runner).toContain("powershellWatchdogMs(CLEANUP_TIMEOUT_MS)");
    expect(mini).toContain("if (dest.width !== src.width) dest.width = src.width");
    expect(term).toContain("if (socketRef.current !== socket) return");
    expect(term).toContain("readyState === WebSocket.OPEN");
    expect(term).toContain('fill ? "h-full min-h-0 gap-2"');
    expect(drawer).toContain("pointercancel");
    expect(desktop).toContain("shotAliveRef");
    expect(desktop).toContain("Capture may stay black until the session is unlocked");
    expect(fleet).toContain("formatLockPill");
    expect(fleet).toContain("Lid Closed");
    expect(fleet).not.toContain("friend PC");
    expect(desktop).not.toContain("friend PC");
    expect(session).toContain("SetReadDeadline");
    expect(session).toContain("debug.FreeOSMemory()");
    expect(session).toContain("msg.LowData != nil");
    expect(writer).toContain("SetWriteDeadline");
    expect(protocol).toContain('json:"lowData,omitempty"');
    expect(hw).toContain("needInputCount");
    expect(hw).toContain("haveOutputCount");
    expect(hw).toContain("release(buf.Events)");
    expect(hw).toContain("e.releaseD3D()");
    expect(d3d).toContain("SetMultithreadProtected");
    expect(dxgi).toContain("takeSnap");
    expect(wasapi).toContain("propVariantClear");
  });
});
