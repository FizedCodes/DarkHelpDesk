import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sideBySideRowLayout, sideBySideTheaterRowLayout } from "../client/src/desktopUi.js";
import { APP_VERSION } from "../client/src/appVersion.js";
import {
  readAdvStatistics,
  readZoomWheelModifier,
  remoteKeysForZoomModifier,
  wheelZoomModifierActive,
  writeAdvStatistics,
  writeZoomWheelModifier,
} from "../client/src/viewerLocalPrefs.js";
import { shouldShowMiniPlayer } from "../client/src/keepSession.js";
import { tileEncodeUpscaleWarning } from "../client/src/desktopUi.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readText(relative: string): Promise<string> {
  return readFile(path.join(root, relative), "utf8");
}

describe("v1.24.18 viewer polish", () => {
  it("bumps the viewer to 1.24.18", async () => {
    expect(APP_VERSION).toBe("1.24.23");
    const version = await readText("streamer/internal/version/version.go");
    expect(version).toContain('Number = "1.24.23"');
  });

  it("persists Adv statistics and zoom modifier locally", () => {
    const storage = new Map<string, string>();
    const mock = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
    };
    expect(readAdvStatistics(mock)).toBe(true);
    writeAdvStatistics(false, mock);
    expect(readAdvStatistics(mock)).toBe(false);
    expect(readZoomWheelModifier(mock)).toBe("ctrl");
    writeZoomWheelModifier("alt", mock);
    expect(readZoomWheelModifier(mock)).toBe("alt");
    expect(remoteKeysForZoomModifier("ctrlAlt")).toEqual(["Control", "Alt"]);
    expect(wheelZoomModifierActive({ ctrlKey: false, altKey: false, shiftKey: false }, "none", false)).toBe(false);
    expect(wheelZoomModifierActive({ ctrlKey: false, altKey: false, shiftKey: false }, "none", true)).toBe(true);
    expect(wheelZoomModifierActive({ ctrlKey: false, altKey: true, shiftKey: false }, "alt", false)).toBe(true);
  });

  it("shows the floating mini player on other modules during a live kept session", () => {
    expect(shouldShowMiniPlayer({ keepSession: true, live: true, onDesktop: false })).toBe(true);
    expect(shouldShowMiniPlayer({ keepSession: true, live: false, onDesktop: false })).toBe(false);
  });

  it("reports upscale when the encoded frame is narrower than the tile", () => {
    expect(tileEncodeUpscaleWarning(1280, 800, 2)).toMatch(/Stream 1280px/);
    expect(tileEncodeUpscaleWarning(1920, 960, 1)).toBeNull();
  });

  it("sizes theater dual tiles to full width with no row letterbox height slack", () => {
    const layout = sideBySideTheaterRowLayout({
      boxWidth: 1920,
      monitors: [
        { width: 1920, height: 1080 },
        { width: 1920, height: 1080 },
      ],
      splitRatio: 0.5,
    });
    expect(layout.rowWidth).toBe(1920);
    expect(layout.rowHeight).toBe(Math.round(960 / (16 / 9)));
    for (const tile of layout.tiles) {
      expect(Math.abs(tile.width / tile.height - 16 / 9)).toBeLessThan(0.02);
    }
  });

  it("sizes dual tiles to exact 16:9 boxes without stretching the row", () => {
    const layout = sideBySideRowLayout({
      boxWidth: 1200,
      boxHeight: 700,
      monitors: [
        { width: 1920, height: 1080 },
        { width: 1920, height: 1080 },
      ],
      splitRatio: 0.5,
    });
    expect(layout.tiles).toHaveLength(2);
    for (const tile of layout.tiles) {
      expect(Math.abs(tile.width / tile.height - 16 / 9)).toBeLessThan(0.02);
    }
    expect(layout.rowWidth).toBeLessThanOrEqual(1200);
    expect(layout.rowHeight).toBeLessThanOrEqual(700);
  });

  it("wires Adv statistics, problem pill placement, and zoom suppression in source", async () => {
    const page = await readText("client/src/pages/DesktopPage.tsx");
    const css = await readText("client/src/index.css");
    const session = await readText("client/src/webrtcSession.ts");
    expect(page).toContain("Adv statistics");
    expect(page).toContain("rd-overlay-bc");
    expect(page).not.toContain("rd-overlay-tr");
    expect(css).toContain(".rd-overlay-bc");
    expect(page).toContain("suppressZoomModifierKeys");
    expect(session).toContain("suppressZoomModifierKeys");
    expect(page).toContain("desktop-sideby-side-surface");
    expect(page).toContain("rd-stage-height-handle");
    expect(page).toContain("sideBySideRowLayout");
    expect(page).toContain("sideBySideTheaterRowLayout");
    expect(page).toContain("rd-theater-letterbox");
  });
});