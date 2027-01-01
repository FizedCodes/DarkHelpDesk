import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion";
import { formatMonitorTileLabel } from "../client/src/desktopUi";
import { micButtonCapture } from "../client/src/micSync";
import { DEFAULT_ZOOM_BINDINGS, zoomActionForKeyboard } from "../client/src/viewerLocalPrefs";

const read = (path: string) => readFileSync(path, "utf8");

describe("v1.24.34 enrollment, encoder wording, zoom mode, and mic sync", () => {
  it("pins 1.24.34", () => {
    expect(APP_VERSION).toBe("1.24.42");
    expect(read("streamer/internal/version/version.go")).toContain('Number = "1.24.42"');
  });

  it("shows a friendly Quick Sync fallback and a real failure only on software", () => {
    const hw = formatMonitorTileLabel({
      index: 0,
      fps: 30,
      encoder: "NVENC",
      convertPath: "GPU",
      fallbackReason: "Quick Sync unavailable – using NVIDIA",
    });
    expect(hw).toContain("Quick Sync unavailable – using NVIDIA");
    expect(hw).not.toContain("hardware failed");
    const sw = formatMonitorTileLabel({
      index: 1,
      fps: 12,
      encoder: "SW",
      fallbackReason: "Hardware encoder failed – using software",
    });
    expect(sw).toContain("Hardware encoder failed – using software");
    expect(read("streamer/internal/encode/fallback_policy.go")).toContain("Quick Sync unavailable – using ");
    expect(read("streamer/internal/encode/fallback_policy.go")).not.toContain("matched hardware failed");
  });

  it("keeps the mic button on the streamer capture state after ack", () => {
    expect(micButtonCapture({ micOn: false, micAck: true, held: true, previous: true, saved: true })).toBe(false);
    expect(micButtonCapture({ micOn: true, micAck: true, held: false, previous: false })).toBe(true);
    const page = read("client/src/pages/DesktopPage.tsx");
    expect(page).toContain("micButtonCapture");
    expect(page).toContain('type: "mixer-mic"');
    expect(page).toContain("captureMic: restore.captureMic");
    expect(read("streamer/internal/session/session.go")).toContain("writeMixerAck");
  });

  it("lets the viewer rebind zoom mode and reset it", () => {
    expect(DEFAULT_ZOOM_BINDINGS.mode).toBeNull();
    const bound = { ...DEFAULT_ZOOM_BINDINGS, mode: { kind: "key" as const, key: "z", ctrl: false, alt: false, shift: false, meta: false } };
    expect(zoomActionForKeyboard({ key: "z", ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }, bound, false)).toBe("mode");
    expect(read("client/src/pages/DesktopPage.tsx")).toContain("Zoom mode");
    expect(read("client/src/pages/DesktopPage.tsx")).toContain("mode: null");
  });
});
