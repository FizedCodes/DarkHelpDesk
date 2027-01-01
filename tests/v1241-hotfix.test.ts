import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_FEATURE_FLAGS, readFeatureFlagsFromSearch } from "../client/src/featureFlags.js";
import { APP_VERSION } from "../client/src/appVersion.js";
import { formatMonitorTileLabel, formatMonitorTileTooltip } from "../client/src/desktopUi.js";
import {
  readFeatureFlagsFromUnknown,
  streamerFlagArgs,
} from "../server/src/remote/feature-flags.js";
import { startWebrtcScript } from "../server/src/remote/webrtc.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("v1.24.1 hybrid encode hotfix", () => {
  it("applies ?gpu-convert=0 from the viewer query through streamer start", async () => {
    expect(readFeatureFlagsFromSearch("?gpu-convert=0").gpuConvert).toBe(false);
    expect(readFeatureFlagsFromUnknown({ gpuConvert: false }).gpuConvert).toBe(false);
    const args = streamerFlagArgs({ ...DEFAULT_FEATURE_FLAGS, gpuConvert: false });
    expect(args).toContain("--gpu-convert=false");
    const start = startWebrtcScript(
      "C:\\Users\\alex\\AppData\\Local\\Temp\\DarkHelpDesk-WebRTC\\dhd-webrtc.exe",
      "DHDWebRTCtest",
      false,
      args,
    );
    expect(start).toContain("--gpu-convert=false");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    const pipeline = await readFile(path.join(root, "streamer/internal/session/pipeline.go"), "utf8");
    const main = await readFile(path.join(root, "streamer/cmd/dhd-webrtc/main.go"), "utf8");
    const webrtc = await readFile(path.join(root, "server/src/remote/webrtc.ts"), "utf8");
    expect(page).toContain("flags: readFeatureFlagsFromSearch()");
    expect(webrtc).toContain("streamerFlagArgs(flags)");
    expect(webrtc).toContain("flagsChanged");
    expect(main).toContain('flag.Bool("gpu-convert"');
    expect(session).toContain("encode.SetGPUConvert(enc, flags.Current().GPUConvert)");
    expect(session).toContain("encode.SetGPUConvert(encoder, flags.Current().GPUConvert)");
    expect(pipeline).toContain("encode.SetGPUConvert(encoder, flags.Current().GPUConvert)");
    expect(session).toContain("session flags gpuConvert=");
  });

  it("shows the real per-monitor path and a fallback reason tooltip", () => {
    expect(formatMonitorTileLabel({
      index: 1,
      fps: 12,
      encoder: "QSV CPU",
      convertPath: "GPU",
    })).toContain("QSV · readback");
    expect(formatMonitorTileLabel({
      index: 0,
      fps: 58,
      encoder: "NVENC",
      convertPath: "GPU zero-copy",
    })).toContain("NVENC · GPU zero-copy");
    expect(formatMonitorTileLabel({
      index: 1,
      fps: 30,
      encoder: "SW",
    })).toContain("SW");
    expect(formatMonitorTileTooltip({
      encoder: "QSV",
      convertPath: "readback",
      fallbackReason: "zero-copy failed",
    })).toContain("zero-copy failed");
  });

  it("bumps the app and streamer to 1.24.1", async () => {
    expect(APP_VERSION).toBe("1.24.27");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    expect(version).toContain('Number = "1.24.27"');
  });
});
