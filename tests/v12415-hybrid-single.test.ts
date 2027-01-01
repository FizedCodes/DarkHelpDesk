import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import { formatMonitorTileLabel, sideBySideRowLayout } from "../client/src/desktopUi.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readText(relative: string): Promise<string> {
  return readFile(path.join(root, relative), "utf8");
}

describe("v1.24.18 hybrid encode, single capture, and dual layout", () => {
  it("bumps the app and streamer to 1.24.18", async () => {
    expect(APP_VERSION).toBe("1.24.29");
    const version = await readText("streamer/internal/version/version.go");
    expect(version).toContain('Number = "1.24.29"');
  });

  it("fills the normal dual stage with exact 16:9 tiles", () => {
    const layout = sideBySideRowLayout({
      boxWidth: 1600,
      boxHeight: 900,
      monitors: [
        { width: 1920, height: 1080 },
        { width: 1920, height: 1080 },
      ],
      splitRatio: 0.5,
    });
    expect(layout.rowWidth).toBe(1600);
    expect(layout.tiles[0]?.width).toBe(800);
    expect(layout.tiles[1]?.width).toBe(800);
    for (const tile of layout.tiles) {
      expect(Math.abs(tile.width / tile.height - 16 / 9)).toBeLessThan(0.02);
    }
  });

  it("shows the software fallback reason on the tile", () => {
    expect(formatMonitorTileLabel({
      index: 0,
      fps: 0,
      encoder: "SW",
      fallbackReason: "matched hardware activate failed",
      adapter: "NVIDIA",
    })).toContain("SW · NVIDIA · matched hardware activate failed");
  });

  it("keeps Intel on its own encoder with NVENC as the cross-adapter fallback", async () => {
    const policy = await readText("streamer/internal/encode/adapter_policy.go");
    const pipeline = await readText("streamer/internal/session/pipeline.go");
    const hw = await readText("streamer/internal/encode/hw_windows.go");
    expect(policy).toContain("func AllowCrossAdapterEncode");
    expect(pipeline).toContain("AllowCrossAdapterEncode");
    expect(hw).toContain("capture adapter not bound");
    expect(hw).toContain("Do not activate an MFT until BindAdapter");
  });

  it("captures only the selected monitor in Single and zooms one tile", async () => {
    const capture = await readText("streamer/internal/capture/dxgi_windows.go");
    const page = await readText("client/src/pages/DesktopPage.tsx");
    expect(capture).toContain('mode = "dxgi-single"');
    expect(capture).toContain("SetCaptureScope");
    expect(page).toContain("zoomLevel={tileZoom[item.id] ?? 1}");
    expect(page).toContain("stageBox.width || stageOuterWidthNormal");
  });
});
