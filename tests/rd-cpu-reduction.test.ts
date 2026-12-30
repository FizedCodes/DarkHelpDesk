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
  it("captures only the selected monitor outputs and can start or stop them later", async () => {
    const dxgi = await readFile(path.join(root, "streamer/internal/capture/dxgi_windows.go"), "utf8");
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    expect(dxgi).toContain("ShouldCaptureMonitor(monitorID, id)");
    expect(dxgi).toContain("syncSelectionLocked");
    expect(dxgi).toContain("dxgi stop capture monitor=");
    expect(dxgi).toContain("dxgi start capture monitor=");
    expect(dxgi).toContain("PlanCaptureSelection");
    expect(session).toContain("CaptureMonitors(monitor)");
    expect(dxgi).not.toContain("friend PC");
  });

  it("converts BGRA to NV12 on the GPU and keeps a CPU fallback", async () => {
    const gpu = await readFile(path.join(root, "streamer/internal/encode/gpuconvert_windows.go"), "utf8");
    const hw = await readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    expect(gpu).toContain("VideoProcessorBlt");
    expect(gpu).toContain("MFCreateDXGISurfaceBuffer");
    expect(gpu).toContain("CreateVideoProcessorEnumerator");
    expect(hw).toContain("convert=GPU-convert");
    expect(hw).toContain("convert=CPU-convert");
    expect(hw).toContain("chosen at encoder init");
    const thread = await readFile(path.join(root, "streamer/internal/encode/thread_windows.go"), "utf8");
    expect(thread).toContain("useGPU: true");
    expect(thread).toContain("BindEncoderAdapter(inner, call.luid, call.vendor)");
    expect(hw).toContain("BGRAToNV12Into");
    expect(hw).toContain("SET_D3D_MANAGER before SetOutputType");
  });

  it("selects a hardware encoder on the capture adapter LUID", async () => {
    const hw = await readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    const d3d = await readFile(path.join(root, "streamer/internal/encode/d3d_windows.go"), "utf8");
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    expect(hw).toContain("SelectHardwareEncoder");
    expect(hw).toContain("guidMFTEnumAdapterLUID");
    expect(hw).toContain("encoder select name=");
    expect(hw).toContain("SelectHardwareEncoderOnce");
    expect(hw).toContain("transformAdapterLUID");
    expect(d3d).toContain("createD3D11DeviceOnAdapter");
    expect(d3d).toContain("dxgiAdapterByLUID");
    const dxgi = await readFile(path.join(root, "streamer/internal/capture/dxgi_windows.go"), "utf8");
    expect(dxgi).toContain("adapterLUIDFromOutputParent");
    expect(dxgi).toContain("adapterLUIDFromDXGIOutput");
    expect(dxgi).toContain("iidDXGIAdapter1");
    expect(dxgi).toContain("GetDesc1");
    expect(dxgi).toContain("GetParent");
    expect(session).toContain("bindMonitorAdapter");
  });

  it("recreates a timed-out hardware encoder and retries hardware after software fallback", async () => {
    const hw = await readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    const recover = await readFile(path.join(root, "streamer/internal/encode/recover.go"), "utf8");
    expect(hw).toContain("recreateHardware");
    expect(hw).toContain("TransientHardwareError");
    expect(hw).toContain("errNeedMoreInput");
    expect(recover).toContain("hardwareFallbackAfterCount = 2");
    expect(recover).toContain("hwRetryAfter");
    expect(recover).toContain("60 * time.Second");
    expect(recover).toContain("hwRecreateRateLimit");
    expect(recover).toContain("need_more_input");
  });

  it("paces a static desktop at 5-10 Hz and lengthens idle refresh to 2s", async () => {
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    const send = await readFile(path.join(root, "streamer/internal/session/monitor_send.go"), "utf8");
    const pace = await readFile(path.join(root, "streamer/internal/capture/pace.go"), "utf8");
    expect(session).toContain("StaticCaptureFPS");
    expect(session).toContain("SetIdle");
    expect(session).toContain("pumpHeartbeat");
    expect(send).toContain("idleRefreshInterval = 2 * time.Second");
    expect(pace).toContain("idleCaptureHz        = 8");
    expect(pace).toContain("IdleAcquireTimeoutMS");
    expect(session).toContain("quietFrames == 0");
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
      encodePath: "NVENC GPU-convert",
      capturePath: "dxgi-multi",
    });
    expect(formatLiveStats(30, 1.2, "H.264", snapshot)).toContain("NVENC GPU-convert");
    expect(formatLiveStats(30, 1.2, "H.264", { encodePath: "SW CPU-convert" })).toContain("SW CPU-convert");
    expect(formatLiveStats(24.4, 3.26, "H.264")).toBe("24 FPS · 3.3 Mbps · H.264");
  });
});
