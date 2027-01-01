import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ACTIVE_MONITOR_TILE_CLASS,
  activeMonitorTileClass,
  formatLiveStats,
  formatMonitorFps,
} from "../client/src/desktopUi.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("all-monitors active display", () => {
  it("draws the speaking-ring outline on the active tile in All view only", async () => {
    const monitors = [{ id: "monitor-1" }, { id: "monitor-2" }];
    expect(activeMonitorTileClass({ allView: true, tileId: "monitor-2", monitors, activeIndex: 1 })).toBe(ACTIVE_MONITOR_TILE_CLASS);
    expect(activeMonitorTileClass({ allView: true, tileId: "monitor-1", monitors, activeIndex: 1 })).toBe("");
    expect(activeMonitorTileClass({ allView: false, tileId: "monitor-2", monitors, activeIndex: 1 })).toBe("");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(page).toContain("activeMonitorTileClass");
    expect(page).toContain('allView: monitor === "all"');
    expect(css).toContain(".desktop-monitor-tile-active");
    expect(css).toContain("150ms");
    expect(css).toContain("#22c55e");
    expect(page).not.toContain("friend PC");
  });

  it("shows active/idle state and per-monitor FPS caps on the stats line", () => {
    const line = formatMonitorFps(
      { 0: 58, 1: 1 },
      { "0": "NVENC CPU", "1": "NVENC CPU" },
      { "0": 60, "1": 30 },
      { "0": false, "1": true },
      0,
    );
    expect(line).toContain("m0 58 FPS cap 60 active");
    expect(line).toContain("m1 1 FPS cap 30 idle");
    expect(formatLiveStats(58, 4.2, "H.264", {
      fpsByMonitor: { 0: 58, 1: 1 },
      monitorPaths: { "0": "NVENC CPU", "1": "NVENC CPU" },
      fpsCap: { "0": 60, "1": 30 },
      idle: { "0": false, "1": true },
      activeMonitor: 0,
      viewerLayout: false,
    })).toContain("cap 60 active");
  });

  it("keeps DXGI change detection, live bitrate, and the hybrid ladder", async () => {
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    const hw = await readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    const change = await readFile(path.join(root, "streamer/internal/capture/change.go"), "utf8");
    const protocol = await readFile(path.join(root, "streamer/internal/protocol/protocol.go"), "utf8");
    const server = await readFile(path.join(root, "server/src/remote/webrtc-protocol.ts"), "utf8");
    expect(change).toContain("DXGIFrameChanged");
    expect(change).not.toContain("FrameHash");
    expect(session).toContain("AllocateCursorBitrateShares");
    expect(session).toContain("SetBitrateScale");
    expect(session).toContain("CursorMonitorIndex");
    expect(session).toContain("InactiveFPSCap");
    expect(hw).toContain("applyRateControl(e.transform, bitrate, MaxQPForQuality(slider))");
    expect(hw).toContain("codecGetUint");
    expect(hw).toContain("readback=");
    expect(protocol).toContain("activeMonitor");
    expect(protocol).toContain("fpsCap");
    expect(server).toContain("activeMonitor");
    expect(session).not.toContain("VideoProcessorBlt");
  });
});
