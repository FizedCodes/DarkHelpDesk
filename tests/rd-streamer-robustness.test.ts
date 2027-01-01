import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  STREAMER_UPDATE_NOTICE,
  displayOverallFps,
  formatLiveStats,
  formatMonitorFps,
  streamerNeedsUpdate,
} from "../client/src/desktopUi.js";
import { statsSnapshot } from "../client/src/webrtcLiveness.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("streamer robustness bundle", () => {
  it("matches hardware encoders by adapter LUID and refuses a silent cross-adapter pick", async () => {
    const hw = await readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    const adapter = await readFile(path.join(root, "streamer/internal/encode/adapter.go"), "utf8");
    expect(hw).toContain("SelectHardwareEncoder");
    expect(adapter).toContain("refuse cross-adapter hardware MFT");
    expect(adapter).toContain("OtherHardwareEncoder");
  });

  it("walks the encoder fallback ladder and retries H.264 after JPEG", async () => {
    const ladder = await readFile(path.join(root, "streamer/internal/encode/ladder.go"), "utf8");
    const encode = await readFile(path.join(root, "streamer/internal/encode/encode.go"), "utf8");
    const policy = await readFile(path.join(root, "streamer/internal/encode/fallback_policy.go"), "utf8");
    expect(ladder).toContain("RungMatchedHWCPU");
    expect(ladder).toContain("RungOtherHWCPU");
    expect(ladder).toContain("RungSoftware");
    expect(ladder).toContain("RungJPEG");
    expect(ladder).toContain("jpegRetryAfter     = 45 * time.Second");
    expect(encode).toContain("maybeRetryH264Locked");
    expect(policy).toContain("software H.264 -> JPEG");
  });

  it("gives each monitor a bandwidth budget and caps JPEG fallback", async () => {
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    const hw = await readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    expect(session).toContain("NewFairnessController");
    expect(session).toContain("JPEGFallbackMaxFPS");
    expect(session).toContain("JPEGFallbackMaxWidth");
    expect(hw).toContain("applyRateControl(e.transform, bitrate, MaxQPForQuality(slider))");
    expect(hw).not.toContain("e.bitrate != bitrate || e.qualityVsSpeed");
  });

  it("uses DXGI dirty rects for change detection and shows FPS per monitor", async () => {
    const change = await readFile(path.join(root, "streamer/internal/capture/change.go"), "utf8");
    const dxgi = await readFile(path.join(root, "streamer/internal/capture/dxgi_windows.go"), "utf8");
    expect(change).toContain("DXGIFrameChanged");
    expect(change).not.toContain("FrameHash");
    expect(dxgi).toContain("GetFrameDirtyRects");
    expect(dxgi).toContain("outputDesktopChanged");
    expect(formatMonitorFps({ 0: 60, 1: 1 }, { "0": "NVENC CPU", "1": "JPEG" })).toContain("m0 60 FPS NVENC CPU");
    expect(formatMonitorFps({ 0: 60, 1: 1 }, { "0": "NVENC CPU", "1": "JPEG" })).toContain("m1 1 FPS JPEG");
    expect(displayOverallFps(1, { 0: 58, 1: 0.4 })).toBe(58);
    const snapshot = statsSnapshot({
      decodedByMonitor: { 0: 58, 1: 1 },
      bytes: 40_000,
      elapsedMs: 1000,
      codec: "H.264",
      encodePath: "NVENC CPU",
      monitorPaths: { "0": "NVENC CPU", "1": "QSV CPU" },
      streamerVersion: "1.24.8",
      streamerHash: "abc123def456",
    });
    const line = formatLiveStats(snapshot.fps, snapshot.mbps, "H.264", { ...snapshot, viewerLayout: false });
    expect(line).toContain("58 FPS");
    expect(line).toContain("m0 58 FPS");
    expect(line).toContain("1.24.8/abc123def456");
    expect(line).not.toContain("friend PC");
    const layout = formatLiveStats(snapshot.fps, snapshot.mbps, "H.264", { ...snapshot, viewerLayout: true, slowBy: "none" });
    expect(layout).toContain("58 FPS");
    expect(layout).not.toContain("m0 58 FPS");
    expect(layout).not.toContain("abc123def456");
    expect(layout).not.toContain("slowed by none");
  });

  it("keeps PR #19 ACCESS_LOST recreate, serial encode, and 60 FPS defaults", async () => {
    const dxgi = await readFile(path.join(root, "streamer/internal/capture/dxgi_windows.go"), "utf8");
    const sessionSrc = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    const congestion = await readFile(path.join(root, "streamer/internal/session/congestion.go"), "utf8");
    const nv12 = await readFile(path.join(root, "streamer/internal/encode/nv12.go"), "utf8");
    const thread = await readFile(path.join(root, "streamer/internal/encode/thread_windows.go"), "utf8");
    const client = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    const pageDefault = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const start = await readFile(path.join(root, "server/src/remote/webrtc.ts"), "utf8");
    expect(dxgi).toContain("dxgiErrorAccessLost");
    expect(dxgi).toContain("AcquireTimeoutMS(c.fps, firstFrame)");
    expect(sessionSrc).toContain("encodeCaptured(encoder, width, height, bgra, gpu, quality, needScale)");
    expect(sessionSrc).toContain("writer.IsCongested()");
    expect(sessionSrc).toContain("targetKbps=");
    expect(sessionSrc).toContain("sentKbps=");
    expect(version).toContain('Number = "1.24.26"');
    expect(congestion).toContain("queued audio alone is not congestion");
    expect(nv12).toContain("return 60");
    expect(thread).toContain("call.setFPS");
    expect(thread).toContain("call.setScale");
    expect(client).toContain("fps: options.fps === 30 ? 30 : 60");
    expect(pageDefault).toContain("useState(60)");
    expect(start).toContain("--fps ${lowData ? 12 : 60}");
  });

  it("shows streamer hash, encode path, and reconnects when the Lab exe differs", async () => {
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const webrtc = await readFile(path.join(root, "server/src/remote/webrtc.ts"), "utf8");
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    expect(page).toContain("STREAMER_UPDATE_NOTICE");
    expect(page).toContain("streamerNeedsUpdate");
    expect(webrtc).toContain("runningStreamerMismatch");
    expect(webrtc).toContain("Replacing the running streamer with the Lab binary");
    expect(session).toContain("StreamerHash");
    expect(session).not.toContain("BindCaptureDevice");
    expect(STREAMER_UPDATE_NOTICE).toBe("Reconnect to update streamer");
    expect(streamerNeedsUpdate("aaaaaaaaaaaa", "bbbbbbbbbbbb")).toBe(true);
    expect(streamerNeedsUpdate("abc123def456ffff", "abc123def456")).toBe(false);
    expect(page).not.toContain("friend PC");
  });
});
