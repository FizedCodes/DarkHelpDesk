import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_FEATURE_FLAGS, readFeatureFlagsFromSearch, resolveViewerFeatureFlags } from "../client/src/featureFlags.js";
import {
  featureFlagsQuery,
  readFeatureFlagsFromSearch as readServerFlagsFromSearch,
  readFeatureFlagsFromUnknown,
  streamerFlagArgs,
} from "../server/src/remote/feature-flags.js";
import { startWebrtcScript } from "../server/src/remote/webrtc.js";
import { APP_VERSION } from "../client/src/appVersion.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("v1.23.1 flag query, idle verify, and timings", () => {
  it("lets a viewer query turn one flag off without losing the others", () => {
    expect(readFeatureFlagsFromSearch("?gpu-convert=0").gpuConvert).toBe(false);
    expect(readFeatureFlagsFromSearch("?idle-verify=0").idleVerify).toBe(false);
    expect(resolveViewerFeatureFlags({ gpuConvert: true, idleVerify: true }, "?gpu-convert=0").gpuConvert).toBe(false);
    expect(resolveViewerFeatureFlags({ gpuConvert: false }, "").gpuConvert).toBe(false);
    expect(resolveViewerFeatureFlags({ gpuConvert: false }, "?gpu-convert=1").gpuConvert).toBe(true);
    expect(readServerFlagsFromSearch("gpu-convert=0&idle-verify=0").gpuConvert).toBe(false);
    expect(readFeatureFlagsFromUnknown({ idleVerify: false }).idleVerify).toBe(false);
    expect(streamerFlagArgs({ ...DEFAULT_FEATURE_FLAGS, idleVerify: false })).toContain("--idle-verify=false");
    expect(featureFlagsQuery({ ...DEFAULT_FEATURE_FLAGS, gpuConvert: false })).toContain("gpu-convert=0");
    const start = startWebrtcScript(
      "C:\\Users\\alex\\AppData\\Local\\Temp\\DarkHelpDesk-WebRTC\\dhd-webrtc.exe",
      "DHDWebRTCtest",
      false,
      streamerFlagArgs({ ...DEFAULT_FEATURE_FLAGS, gpuConvert: false, idleVerify: false }),
    );
    expect(start).toContain("--gpu-convert=false");
    expect(start).toContain("--idle-verify=false");
  });

  it("wires the query through start, the bridge hello, and streamer diagnostics", async () => {
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const routes = await readFile(path.join(root, "server/src/remote/routes.ts"), "utf8");
    const start = await readFile(path.join(root, "server/src/remote/webrtc.ts"), "utf8");
    const bridge = await readFile(path.join(root, "server/src/remote/webrtc-bridge.ts"), "utf8");
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    const app = await readFile(path.join(root, "client/src/App.tsx"), "utf8");
    expect(page).toContain("flags: readFeatureFlagsFromSearch()");
    expect(routes).toContain("readFeatureFlagsFromUnknown(req.body?.flags");
    expect(start).toContain("streamerFlagArgs(flags)");
    expect(bridge).toContain("featureFlags: sessionFlags");
    expect(app).toContain("resolveViewerFeatureFlags");
    expect(session).toContain("mpoMiss=");
    expect(session).toContain("viewer-stats");
    expect(session).toContain("StreamerMs:");
    expect(session).not.toContain("StreamerMs:     0");
    expect(APP_VERSION).toBe("1.24.22");
  });
});
