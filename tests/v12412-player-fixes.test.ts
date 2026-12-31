import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PLAYER_MIN_WIDTH_PX, playerSizeAtWidth, resizedPlayerSize, usablePlayerWidthPref } from "../client/src/desktopUi.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readText(relative: string): Promise<string> {
  return readFile(path.join(root, relative), "utf8");
}

async function readPage(): Promise<string> {
  return readText("client/src/pages/DesktopPage.tsx");
}

function block(text: string, startMarker: string, endMarker: string): string {
  const start = text.indexOf(startMarker);
  expect(start, startMarker).toBeGreaterThanOrEqual(0);
  const end = text.indexOf(endMarker, start + startMarker.length);
  expect(end, endMarker).toBeGreaterThan(start);
  return text.slice(start, end);
}

describe("v1.24.17 player resize cap", () => {
  const fit = { width: 1358, height: 764 };

  it("caps a drag at the full container width and keeps 16:9", () => {
    const size = playerSizeAtWidth({ width: 5000, fit, aspect: 16 / 9, maxWidth: 1900 });
    expect(size.width).toBe(1900);
    expect(size.height).toBe(Math.round(1900 / (16 / 9)));
  });

  it("keeps the height-bound fit as the cap when no container width is given", () => {
    expect(playerSizeAtWidth({ width: 5000, fit, aspect: 16 / 9 })).toEqual(fit);
  });

  it("keeps the minimum width unchanged when the container cap is used", () => {
    expect(playerSizeAtWidth({ width: 10, fit, aspect: 16 / 9, maxWidth: 1900 }).width).toBe(PLAYER_MIN_WIDTH_PX);
  });

  it("clamps a stored width that no longer fits a narrower container", () => {
    const size = resizedPlayerSize({ fit, aspect: 16 / 9, requestedWidth: 1600, maxWidth: 1100 });
    expect(size).toEqual({ width: 1100, height: Math.round(1100 / (16 / 9)) });
  });
});

describe("v1.24.17 saved player width", () => {
  it("ignores saved widths below the minimum so a collapsed player never comes back", () => {
    expect(usablePlayerWidthPref(200)).toBe(0);
    expect(usablePlayerWidthPref(PLAYER_MIN_WIDTH_PX - 1)).toBe(0);
    expect(usablePlayerWidthPref(PLAYER_MIN_WIDTH_PX)).toBe(PLAYER_MIN_WIDTH_PX);
    expect(usablePlayerWidthPref(900.4)).toBe(900);
    expect(usablePlayerWidthPref(undefined)).toBe(0);
    expect(usablePlayerWidthPref(Number.NaN)).toBe(0);
  });
});

describe("v1.24.17 desktop layout source", () => {
  it("does not hide tiny or detached measurements, and re-measures when the route returns", async () => {
    const page = await readText("client/src/pages/DesktopPage.tsx");
    const measureTop = block(page, "const measureStageTop = useCallback(() => {", "useLayoutEffect(() => {");
    expect(measureTop).toContain("node.getClientRects().length === 0");
    const stageBox = block(page, "const measure = () => {", "}, [mixerOpen, wideViewport, onDesktopRoute, monitor, layout, theaterLayout, theaterPlayer]);");
    expect(stageBox).toContain("node.getClientRects().length === 0");
    expect(page).toContain("setPlayerWidthPref(usablePlayerWidthPref(prefs.playerWidth));");
    expect(page).toContain("setDualWidthPref(usablePlayerWidthPref(prefs.dualWidth));");
  });

  it("caps the resize handle at the container width and never saves a collapsed width", async () => {
    const page = await readText("client/src/pages/DesktopPage.tsx");
    expect(page).toContain("const playerMaxWidth = stageBox.width || stageFit.width;");
    expect(page).toContain("maxWidth: playerMaxWidth");
    const end = block(page, "const endPlayerResize = (event", "const resetPlayerSize = () => {");
    expect(end).toContain("const width = usablePlayerWidthPref(size.width);");
    expect(end).toContain("if (!width) return;");
  });

  it("ties Theater to sidebar-hidden mode and restores the saved sidebar state when it turns off", async () => {
    const page = await readPage();
    const toggle = block(page, "const toggleTheaterPlayer = () => {", "const orderedMonitors");
    expect(toggle).toContain("setTheaterPlayerMode(next);");
    const setter = block(page, "const setTheaterPlayerMode = (next: boolean) => {", "\n  };");
    expect(setter).toContain("setTheaterMode(next);");
    const layout = await readText("client/src/components/Layout.tsx");
    expect(layout).toContain("setSidebarCollapsed(theaterMode ? true : readSidebarCollapsed());");
  });

  it("puts the view bar above the player in theater and trims the extra scroll room", async () => {
    const page = await readText("client/src/pages/DesktopPage.tsx");
    expect(page).toContain("rd-theater-layout");
    expect(page).toContain("THEATER_VIEWPORT_BOTTOM_INSET_PX");
    const css = await readText("client/src/index.css");
    expect(css).not.toContain(".rd-theater > .rd-top-bar");
    expect(css).not.toContain(".rd-theater > .desktop-stage");
  });

  it("keeps the status pills on one line inside a small player", async () => {
    const css = await readText("client/src/index.css");
    const pill = block(css, ".status-pill {", "}");
    expect(pill).toContain("white-space: nowrap;");
    expect(pill).toContain("text-overflow: ellipsis;");
    const overlay = block(css, ".rd-overlay-tl {", "}");
    expect(overlay).toContain("flex-wrap: nowrap;");
    expect(css).toContain("container-type: inline-size;");
  });
});
