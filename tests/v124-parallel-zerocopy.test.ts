import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_FEATURE_FLAGS, readFeatureFlagsFromSearch } from "../client/src/featureFlags.js";
import { APP_VERSION } from "../client/src/appVersion.js";
import { formatMonitorTileLabel } from "../client/src/desktopUi.js";
import { readPriorityFromSearch } from "../client/src/viewerPriority.js";
import {
  featureFlagsQuery,
  readFeatureFlags,
  streamerFlagArgs,
} from "../server/src/remote/feature-flags.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("v1.24.0 parallel monitors and GPU zero-copy", () => {
  it("defaults the new flags on and honors env, query, and streamer kill switches", () => {
    expect(DEFAULT_FEATURE_FLAGS.parallelMonitors).toBe(true);
    expect(DEFAULT_FEATURE_FLAGS.zeroCopy).toBe(true);
    expect(readFeatureFlagsFromSearch("?parallel-monitors=0").parallelMonitors).toBe(false);
    expect(readFeatureFlagsFromSearch("?zero-copy=0").zeroCopy).toBe(false);
    expect(readFeatureFlags({ DHD_PARALLEL_MONITORS: "0" }).parallelMonitors).toBe(false);
    expect(readFeatureFlags({ DHD_ZERO_COPY: "false" }).zeroCopy).toBe(false);
    expect(streamerFlagArgs({ ...DEFAULT_FEATURE_FLAGS, parallelMonitors: false, zeroCopy: false })).toContain("--parallel-monitors=false");
    expect(streamerFlagArgs({ ...DEFAULT_FEATURE_FLAGS, parallelMonitors: false, zeroCopy: false })).toContain("--zero-copy=false");
    expect(featureFlagsQuery({ ...DEFAULT_FEATURE_FLAGS, zeroCopy: false })).toContain("zero-copy=0");
  });

  it("lets a hidden viewer query pin priority for headless tests", () => {
    expect(readPriorityFromSearch("?priority=follow&priorityMonitor=1")).toEqual({ mode: "follow", monitor: 1 });
    expect(readPriorityFromSearch("?priority=pin&priority-monitor=0")).toEqual({ mode: "pin", monitor: 0 });
    expect(readPriorityFromSearch("")).toEqual({ mode: null, monitor: null });
  });

  it("shows the GPU zero-copy convert label on the monitor tile", () => {
    expect(formatMonitorTileLabel({
      index: 0,
      fps: 58,
      encoder: "NVENC",
      convertPath: "GPU zero-copy",
    })).toContain("NVENC · GPU zero-copy");
  });

  it("bumps the app and streamer to 1.24.0 and keeps the serial fallback", async () => {
    expect(APP_VERSION).toBe("1.24.33");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    const pipeline = await readFile(path.join(root, "streamer/internal/session/pipeline.go"), "utf8");
    const flags = await readFile(path.join(root, "streamer/internal/flags/flags.go"), "utf8");
    expect(version).toContain('Number = "1.24.33"');
    expect(session).toContain("pumpMediaSerial");
    expect(session).toContain("encodeCaptured(encoder, width, height, bgra, gpu, quality, needScale)");
    expect(pipeline).toContain("pumpMediaParallel");
    expect(pipeline).toContain("LockOSThread");
    expect(flags).toContain("DHD_PARALLEL_MONITORS");
    expect(flags).toContain("DHD_ZERO_COPY");
  });
});
