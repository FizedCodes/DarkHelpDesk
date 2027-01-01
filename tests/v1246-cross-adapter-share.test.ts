import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import { DEFAULT_FEATURE_FLAGS, readFeatureFlagsFromSearch } from "../client/src/featureFlags.js";
import { formatMonitorTileLabel, formatMonitorTileTooltip } from "../client/src/desktopUi.js";
import { featureFlagsQuery, readFeatureFlags, streamerFlagArgs } from "../server/src/remote/feature-flags.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("v1.24.7 cross-adapter GPU share", () => {
  it("defaults crossAdapterShare on and honors the kill switches", () => {
    expect(DEFAULT_FEATURE_FLAGS.crossAdapterShare).toBe(true);
    expect(readFeatureFlagsFromSearch("?cross-adapter-share=0").crossAdapterShare).toBe(false);
    expect(readFeatureFlags({ DHD_CROSS_ADAPTER_SHARE: "0" }).crossAdapterShare).toBe(false);
    expect(streamerFlagArgs({ ...DEFAULT_FEATURE_FLAGS, crossAdapterShare: false })).toContain("--cross-adapter-share=false");
    expect(featureFlagsQuery({ ...DEFAULT_FEATURE_FLAGS, crossAdapterShare: false })).toContain("cross-adapter-share=0");
  });

  it("shows the shared GPU label and the fallback reason", () => {
    expect(formatMonitorTileLabel({
      index: 1,
      fps: 48,
      encoder: "NVENC",
      convertPath: "GPU shared (Intel→NVIDIA)",
    })).toContain("NVENC · GPU shared (Intel→NVIDIA)");
    expect(formatMonitorTileTooltip({
      encoder: "NVENC",
      convertPath: "CPU",
      fallbackReason: "cross-adapter share failed: OpenSharedResource1 0x80070057",
    })).toContain("cross-adapter share failed");
  });

  it("bumps the app and streamer to 1.24.7", async () => {
    expect(APP_VERSION).toBe("1.24.28");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    const flags = await readFile(path.join(root, "streamer/internal/flags/flags.go"), "utf8");
    expect(version).toContain('Number = "1.24.28"');
    expect(flags).toContain("DHD_CROSS_ADAPTER_SHARE");
    expect(flags).not.toContain("friend PC");
  });
});
