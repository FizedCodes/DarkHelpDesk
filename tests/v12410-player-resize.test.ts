import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PLAYER_MIN_WIDTH_PX, playerFitSize, playerSizeAtWidth, resizedPlayerSize } from "../client/src/desktopUi.js";
import { hostViewerPrefsSchema } from "../server/src/viewerPrefs.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readPage(): Promise<string> {
  return (await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8")).replaceAll("\r\n", "\n");
}

function handlerSource(page: string): string {
  const start = page.indexOf("const startPlayerResize");
  const reset = page.indexOf("const resetPlayerSize");
  const end = page.indexOf("\n  };\n", reset);
  expect(start).toBeGreaterThan(0);
  expect(reset).toBeGreaterThan(start);
  expect(end).toBeGreaterThan(reset);
  return page.slice(start, end);
}

describe("player resize is display-side only", () => {
  const fit = playerFitSize({ containerWidth: 1675, availableHeight: 764, aspect: 16 / 9 });

  it("keeps the automatic fit when no width is stored", () => {
    expect(resizedPlayerSize({ fit, aspect: 16 / 9, requestedWidth: 0 })).toEqual(fit);
  });

  it("keeps a stored width exact 16:9 and centered inside the fit", () => {
    const size = playerSizeAtWidth({ width: 900, fit, aspect: 16 / 9 });
    expect(size).toEqual({ width: 900, height: 506 });
    expect(size.height).toBeLessThanOrEqual(fit.height);
  });

  it("clamps a drag between the minimum width and the bottom-margin fit", () => {
    expect(playerSizeAtWidth({ width: 50, fit, aspect: 16 / 9 }).width).toBe(PLAYER_MIN_WIDTH_PX);
    const big = playerSizeAtWidth({ width: 5000, fit, aspect: 16 / 9 });
    expect(big).toEqual(fit);
    expect(big.height).toBeLessThanOrEqual(764);
  });

  it("uses the stored width for dual-view tiles at the combined aspect", () => {
    const dualFit = playerFitSize({ containerWidth: 1675, availableHeight: 764, aspect: 3840 / 1080 });
    const size = resizedPlayerSize({ fit: dualFit, aspect: 3840 / 1080, requestedWidth: 1000 });
    expect(size.width).toBe(1000);
    expect(Math.abs(size.width / size.height - 3840 / 1080)).toBeLessThan(0.01);
  });

  it("applies the drag as direct CSS on animation frames and only commits on release", async () => {
    const page = await readPage();
    const handlers = handlerSource(page);
    expect(handlers).toContain("window.requestAnimationFrame");
    expect(handlers).toContain("stage.style.width = `${size.width}px`;");
    expect(handlers).toContain("stage.style.height = `${size.height}px`;");
    expect(handlers).toContain("window.cancelAnimationFrame(drag.frame)");
  });

  it("never renegotiates, rescales the encode, or requests keyframes from a resize", async () => {
    const page = await readPage();
    const handlers = handlerSource(page);
    for (const forbidden of [
      "requestZoomKeyframe",
      "requestKeyframe",
      "setViewerZoom",
      "webrtcRef.current?.send",
      "rfbRef.current",
      "api<",
      "setQuality",
      "setFps",
      "setMonitor(",
      "resolution",
    ]) {
      expect(handlers, forbidden).not.toContain(forbidden);
    }
  });

  it("saves the size per host through the viewer prefs, with a reset that clears it", async () => {
    const page = await readPage();
    const handlers = handlerSource(page);
    expect(handlers).toContain("saveViewerPrefs(selected.id, drag.dual ? { dualWidth: width } : { playerWidth: width })");
    expect(handlers).toContain("saveViewerPrefs(selected.id, singleStageView ? { playerWidth: 0 } : { dualWidth: 0 })");
    expect(page).toContain("setPlayerWidthPref(usablePlayerWidthPref(prefs.playerWidth));");
    expect(page).toContain("setDualWidthPref(usablePlayerWidthPref(prefs.dualWidth));");
  });

  it("persists the widths through the server schema and the client type", async () => {
    const parsed = hostViewerPrefsSchema.parse({ playerWidth: 1358, dualWidth: 1275 });
    expect(parsed).toEqual({ playerWidth: 1358, dualWidth: 1275 });
    const client = await readFile(path.join(root, "client/src/viewerPrefs.ts"), "utf8");
    expect(client).toContain("playerWidth?: number;");
    expect(client).toContain("dualWidth?: number;");
  });
});
