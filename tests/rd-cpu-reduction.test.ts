import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { formatLiveStats, VNC_FULL_DESKTOP_NOTE, vncSingleMonitorNote } from "../client/src/desktopUi.js";
import { statsSnapshot } from "../client/src/webrtcLiveness.js";
import { isDotenvStartupLine } from "../server/src/logs/serverLog.js";
import { vncSupportsSingleMonitorClip } from "../server/src/remote/vnc.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("remote CPU reduction bundle", () => {
  it("keeps PR #19 per-monitor capture on the serial encode path", async () => {
    const dxgi = await readFile(path.join(root, "streamer/internal/capture/dxgi_windows.go"), "utf8");
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    expect(dxgi).toContain("CaptureMonitors");
    expect(dxgi).toContain("AcquireTimeoutMS(c.fps, firstFrame)");
    expect(session).toContain("CaptureMonitors(monitor)");
    expect(session).toContain("encodeCaptured(encoder, width, height, bgra, gpu, quality, needScale)");
    expect(dxgi).not.toContain("friend PC");
  });

  it("keeps CPU NV12 conversion on the Media Foundation hot path", async () => {
    const hw = await readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    expect(hw).toContain("BGRAToNV12Into");
    expect(hw).toContain("SET_D3D_MANAGER before SetOutputType");
    expect(hw).not.toContain("VideoProcessorBlt");
    expect(hw).not.toContain("convert=GPU-convert");
  });

  it("selects a hardware encoder on the capture adapter LUID", async () => {
    const hw = await readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    const d3d = await readFile(path.join(root, "streamer/internal/encode/d3d_windows.go"), "utf8");
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    expect(hw).toContain("SelectHardwareEncoder");
    expect(hw).toContain("guidMFTEnumAdapterLUID");
    expect(hw).toContain("encoder select name=");
    expect(hw).toContain("transformAdapterLUID");
    expect(d3d).toContain("createD3D11DeviceOnAdapter");
    expect(d3d).toContain("dxgiAdapterByLUID");
    expect(session).toContain("encode.BindAdapter");
  });

  it("keeps PR #19 hardware-to-software fallback without encoder watchdog rebuilds", async () => {
    const hw = await readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    const encode = await readFile(path.join(root, "streamer/internal/encode/encode.go"), "utf8");
    expect(hw).toContain("falling back from hardware H.264 to software H.264");
    expect(encode).toContain("maybeRetryH264Locked");
    expect(hw).not.toContain("recreateHardware");
  });

  it("keeps idle keepalive at 2s and 60 FPS acquire timeouts", async () => {
    const send = await readFile(path.join(root, "streamer/internal/session/monitor_send.go"), "utf8");
    const timeout = await readFile(path.join(root, "streamer/internal/capture/timeout.go"), "utf8");
    expect(send).toContain("idleRefreshInterval = 2 * time.Second");
    expect(timeout).toContain("AcquireTimeoutMS");
    expect(timeout).not.toContain("idleCaptureHz");
  });

  it("shows that VNC still encodes the full desktop for a single monitor", async () => {
    expect(vncSupportsSingleMonitorClip("tight")).toBe(false);
    expect(vncSingleMonitorNote("vnc", "monitor-1", 2)).toBe(VNC_FULL_DESKTOP_NOTE);
    expect(vncSingleMonitorNote("vnc", "all", 2)).toBeNull();
    expect(vncSingleMonitorNote("webrtc", "monitor-1", 2)).toBeNull();
    expect(VNC_FULL_DESKTOP_NOTE).toContain("full desktop");
    expect(VNC_FULL_DESKTOP_NOTE).not.toContain("friend PC");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain("vncSingleMonitorNote");
    const vnc = await readFile(path.join(root, "server/src/remote/vnc.ts"), "utf8");
    expect(vnc).toContain("always encodes the full virtual desktop");
  });

  it("labels the dotenv startup line as info", async () => {
    expect(isDotenvStartupLine("◇ injected env (3) from .env")).toBe(true);
    expect(isDotenvStartupLine("[dotenv] injecting env")).toBe(true);
    expect(isDotenvStartupLine("real failure")).toBe(false);
    const source = await readFile(path.join(root, "server/src/logs/serverLog.ts"), "utf8");
    expect(source).toContain("isDotenvStartupLine");
    expect(source).toContain('level = "info"');
  });

  it("shows the active encoder and capture path on the stats line", () => {
    const snapshot = statsSnapshot({
      decodedByMonitor: { 0: 30 },
      bytes: 40_000,
      elapsedMs: 1000,
      codec: "H.264",
      encodePath: "NVENC GPU",
      capturePath: "dxgi-multi",
    });
    expect(formatLiveStats(30, 1.2, "H.264", snapshot)).toContain("NVENC GPU");
    expect(formatLiveStats(30, 1.2, "H.264", { encodePath: "SW" })).toContain("SW");
    expect(formatLiveStats(24.4, 3.26, "H.264")).toBe("24 FPS · 3.3 Mbps · H.264");
    expect(formatLiveStats(42, 1.3, "H.264", { fpsByMonitor: { 0: 42, 1: 0 } })).toContain("main 42 FPS");
  });
});
