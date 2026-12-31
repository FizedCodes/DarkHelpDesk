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
  it("never binds a zero capture LUID and logs the output to adapter map", async () => {
    const dxgi = await readFile(path.join(root, "streamer/internal/capture/dxgi_windows.go"), "utf8");
    const hw = await readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    const adapter = await readFile(path.join(root, "streamer/internal/encode/adapter.go"), "utf8");
    expect(dxgi).toContain("capture map monitor=");
    expect(dxgi).toContain("luid=%#x");
    expect(hw).toContain("capture LUID is 0x0");
    expect(hw).toContain("convert=CPU-convert cross-adapter");
    expect(hw).toContain("refusing NVENC");
    expect(adapter).toContain("refuse cross-adapter hardware MFT");
    expect(dxgi).not.toContain("friend PC");
  });

  it("walks the encoder fallback ladder and retries H.264 after JPEG", async () => {
    const ladder = await readFile(path.join(root, "streamer/internal/encode/ladder.go"), "utf8");
    const encode = await readFile(path.join(root, "streamer/internal/encode/encode.go"), "utf8");
    expect(ladder).toContain("RungMatchedHWGPU");
    expect(ladder).toContain("RungMatchedHWCPU");
    expect(ladder).toContain("RungOtherHWCPU");
    expect(ladder).toContain("RungSoftware");
    expect(ladder).toContain("RungJPEG");
    expect(ladder).toContain("jpegRetryAfter     = 45 * time.Second");
    expect(encode).toContain("maybeRetryH264Locked");
    expect(encode).toContain("falling back after");
  });

  it("gives each monitor a bandwidth budget and caps JPEG fallback", async () => {
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    const writer = await readFile(path.join(root, "streamer/internal/session/writer.go"), "utf8");
    const hw = await readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    expect(session).toContain("NewFairnessController");
    expect(session).toContain("JPEGFallbackMaxFPS");
    expect(session).toContain("JPEGFallbackMaxWidth");
    expect(writer).toContain("IsMonitorCongested");
    expect(hw).toContain("applyRateControl(e.transform, bitrate)");
    expect(hw).not.toContain("e.bitrate != bitrate || e.qualityVsSpeed");
  });

  it("does not count changing pixels as idle and shows FPS per monitor", async () => {
    const change = await readFile(path.join(root, "streamer/internal/capture/recover.go"), "utf8");
    const dxgi = await readFile(path.join(root, "streamer/internal/capture/dxgi_windows.go"), "utf8");
    expect(change).toContain("MonitorPixelsChanged");
    expect(dxgi).toContain("MonitorPixelsChanged");
    expect(formatMonitorFps({ 0: 60, 1: 1 }, { "0": "NVENC GPU", "1": "JPEG" })).toContain("m0 60 FPS NVENC GPU");
    expect(formatMonitorFps({ 0: 60, 1: 1 }, { "0": "NVENC GPU", "1": "JPEG" })).toContain("m1 1 FPS JPEG");
    expect(displayOverallFps(1, { 0: 58, 1: 0.4 })).toBe(58);
    const snapshot = statsSnapshot({
      decodedByMonitor: { 0: 58, 1: 1 },
      bytes: 40_000,
      elapsedMs: 1000,
      codec: "H.264",
      encodePath: "NVENC GPU",
      monitorPaths: { "0": "NVENC GPU", "1": "QSV CPU" },
      streamerVersion: "1.20.0",
      streamerHash: "abc123def456",
    });
    const line = formatLiveStats(snapshot.fps, snapshot.mbps, "H.264", snapshot);
    expect(line).toContain("58 FPS");
    expect(line).toContain("m0 58 FPS");
    expect(line).toContain("1.20.0/abc123def456");
    expect(line).not.toContain("friend PC");
  });

  it("recovers ACCESS_LOST with backoff and recreates GPU textures on size change", async () => {
    const recover = await readFile(path.join(root, "streamer/internal/capture/recover.go"), "utf8");
    const dxgi = await readFile(path.join(root, "streamer/internal/capture/dxgi_windows.go"), "utf8");
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    expect(recover).toContain("50 * time.Millisecond");
    expect(recover).toContain("2 * time.Second");
    expect(recover).toContain("OutputsNeedReenumerate");
    expect(recover).toContain("TextureNeedsRecreate");
    expect(dxgi).toContain("capture recovered ACCESS_LOST");
    expect(dxgi).toContain("capture=gdi-fallback monitor=");
    expect(dxgi).toContain("TextureNeedsRecreate");
    expect(dxgi).toContain("capture recreate GPU texture");
    expect(session).toContain("capture recovery forced keyframe");
    expect(session).toContain("One encode goroutine, matching PR #19");
    const hw = await readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    const retry = await readFile(path.join(root, "streamer/internal/encode/gpu_retry.go"), "utf8");
    const timeoutLog = await readFile(path.join(root, "streamer/internal/encode/timeout_log.go"), "utf8");
    expect(hw).toContain("NoteMFTNeedInputTimeout");
    expect(hw).toContain("resyncAsyncLocked");
    expect(hw).toContain("A missed NeedInput must be recovered here");
    expect(hw).not.toContain("isNeedInputTimeout(err) || TransientHardwareError(err)");
    expect(dxgi).toContain("gpuTex        uintptr");
    expect(dxgi).toContain("singleAdapterLocked");
    expect(dxgi).toContain("AcquireTimeoutMS(c.fps, firstFrame)");
    expect(retry).toContain("GPUConvertShouldDowngrade");
    expect(timeoutLog).toContain("5 * time.Second");
    const change = await readFile(path.join(root, "streamer/internal/capture/change.go"), "utf8");
    const sessionSrc = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    expect(change).toContain("frameHashStride = 64");
    expect(sessionSrc).toContain("encoder.Encode(width, height, bgra, quality)");
    expect(sessionSrc).toContain("watchEncodeProgress");
    expect(sessionSrc).toContain("writer.IsCongested()");
    expect(version).toContain('Number = "1.20.5"');
    const congestion = await readFile(path.join(root, "streamer/internal/session/congestion.go"), "utf8");
    const reconfigure = await readFile(path.join(root, "streamer/internal/encode/reconfigure.go"), "utf8");
    expect(congestion).toContain("queued audio alone is not congestion");
    expect(reconfigure).toContain("BitrateChangeNeedsReconfigure");
    expect(hw).toContain("Never rebuild the transform while METransformNeedInput is outstanding");
    expect(sessionSrc).toContain("encode rate mon=%d requestedFPS=%d pacingFPS=%d encoderFPS=%d bitrate=%d");
    const nv12 = await readFile(path.join(root, "streamer/internal/encode/nv12.go"), "utf8");
    const client = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    const pageDefault = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const start = await readFile(path.join(root, "server/src/remote/webrtc.ts"), "utf8");
    expect(nv12).toContain("return defaultFPS");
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
    expect(session).toContain("encodeAndSendMonitor");
    expect(session).toContain("pending");
    expect(session).not.toContain("BindCaptureDevice");
    expect(STREAMER_UPDATE_NOTICE).toBe("Reconnect to update streamer");
    expect(streamerNeedsUpdate("aaaaaaaaaaaa", "bbbbbbbbbbbb")).toBe(true);
    expect(streamerNeedsUpdate("abc123def456ffff", "abc123def456")).toBe(false);
    expect(page).not.toContain("friend PC");
  });
});
