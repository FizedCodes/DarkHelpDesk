import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import {
  clampBottomMargin,
  formatLiveStats,
  formatMonitorDisplayName,
  singleMonitorStageSize,
} from "../client/src/desktopUi.js";
import { KEYFRAME_WAIT_DEBOUNCE_MS, shouldRequestKeyframe } from "../client/src/webrtcLiveness.js";
import { AdaptiveJitterBuffer, JITTER_TARGET_MAX_MS, JITTER_TARGET_MIN_MS } from "../client/src/audioJitter.js";
import { readLocalViewerPrefs, writeLocalViewerPrefs } from "../client/src/viewerPrefs.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function memoryStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe("v1.24.7 hybrid encoder, zoom, audio, and layout", () => {
  it("labels laptop and external displays from adapter vendor", () => {
    expect(formatMonitorDisplayName({ index: 1, vendor: 0x8086, internal: true })).toBe("Laptop screen (Intel)");
    expect(formatMonitorDisplayName({ index: 0, vendor: 0x10de, internal: false })).toBe("External (NVIDIA)");
    expect(formatMonitorDisplayName({ index: 2, vendor: 0x1002 })).toBe("Display 3 (AMD)");
    expect(formatMonitorDisplayName({ index: 0 })).toBe("Display 1");
  });

  it("shows SW in the header when software encoding is in use", () => {
    expect(formatLiveStats(12, 0.4, "H.264", { encodePath: "SW" })).toContain("SW");
    expect(formatLiveStats(12, 0.4, "H.264", { encodePath: "NVENC CPU", monitorPaths: { "1": "SW" } })).toContain("SW");
  });

  it("sizes the single-monitor stage to the video aspect ratio", () => {
    const wide = singleMonitorStageSize({ videoWidth: 1920, videoHeight: 1080, boxWidth: 1000, boxHeight: 1000 });
    expect(wide.width).toBe(1000);
    expect(wide.height).toBe(563);
    const tall = singleMonitorStageSize({ videoWidth: 1080, videoHeight: 1920, boxWidth: 1000, boxHeight: 800 });
    expect(tall.height).toBe(800);
    expect(tall.width).toBe(450);
  });

  it("persists bottom margin with the other viewer prefs and clamps the range", () => {
    expect(clampBottomMargin(-4)).toBe(0);
    expect(clampBottomMargin(190)).toBe(190);
    expect(clampBottomMargin(900)).toBe(300);
    const storage = memoryStorage();
    writeLocalViewerPrefs("host-1", { bottomMargin: 190, fitMode: "window" }, storage);
    expect(readLocalViewerPrefs("host-1", storage)?.bottomMargin).toBe(190);
  });

  it("rate-limits wait keyframes and keeps zoom from requesting every monitor", async () => {
    expect(KEYFRAME_WAIT_DEBOUNCE_MS).toBeGreaterThanOrEqual(2000);
    expect(shouldRequestKeyframe({ now: 1000, lastRequestAt: 0 })).toBe(true);
    expect(shouldRequestKeyframe({ now: 1500, lastRequestAt: 1000, debounceMs: KEYFRAME_WAIT_DEBOUNCE_MS })).toBe(false);
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain('reason: "zoom"');
    expect(page).toContain("monitorIndex");
    expect(page).not.toContain('onZoomChange={(zoom) => {\n                      tileZoomRef.current[item.id] = zoom;\n                      setViewZoomed(Object.values(tileZoomRef.current).some((value) => value > 1));\n                      webrtcRef.current?.send({ type: "keyframe" });');
    expect(page).not.toContain("friend PC");
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    expect(session).toContain("view switch monitor=");
    expect(session).toContain("keep encoders");
  });

  it("keeps the audio jitter ceiling at 300 ms while the normal target stays low", () => {
    expect(JITTER_TARGET_MIN_MS).toBe(40);
    expect(JITTER_TARGET_MAX_MS).toBe(300);
    const buffer = new AdaptiveJitterBuffer();
    expect(buffer.maxMs).toBe(300);
  });

  it("bumps the app and streamer to 1.24.7", async () => {
    expect(APP_VERSION).toBe("1.24.30");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    expect(version).toContain('Number = "1.24.30"');
    const flags = await readFile(path.join(root, "streamer/internal/flags/flags.go"), "utf8");
    expect(flags).not.toContain("friend PC");
  });
});
