import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import { playerFitSize } from "../client/src/desktopUi.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readPage(): Promise<string> {
  return readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
}

function between(text: string, startMarker: string, endMarker: string): string {
  const start = text.indexOf(startMarker);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = text.indexOf(endMarker, start);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end);
}

function inOrder(slice: string, needles: string[]): void {
  let at = -1;
  for (const needle of needles) {
    const idx = slice.indexOf(needle);
    expect(idx, needle).toBeGreaterThan(at);
    at = idx;
  }
}

describe("v1.24.11 Remote Desktop layout", () => {
  it("puts each control in exactly one bar, in the agreed order", async () => {
    const page = await readPage();
    const topBar = between(page, 'className="rd-top-bar', "{mobile && controlsOpen");
    const remoteBar = between(page, 'className="rd-remote-bar', 'className="desktop-scroll-room');
    inOrder(topBar, [
      'label="Disconnect"',
      'label="Refresh"',
      'label="Zoom mode"',
      'label="Zoom in"',
      'label="Zoom out"',
      'label="Theater"',
      'label="Fullscreen"',
      'aria-label="FPS"',
      'aria-label="Display"',
      'label="Single"',
      'label="Dual"',
      'label="Audio Mixer"',
      'label="More"',
    ]);
    inOrder(remoteBar, [
      'aria-label="Quality"',
      'label="Grab Screenshot"',
      'label="Clipboard"',
      'label="Ctrl+Alt+Del"',
      "formatHotkey(hotkey)",
      'label="Click to track"',
      'label="Mic"',
      'label="Speaker mute"',
      'label="View-Only"',
    ]);
    expect((topBar.match(/setMixerOpen\(true\)/g) ?? []).length).toBe(1);
    expect((page.match(/label="Ctrl\+Alt\+Del"/g) ?? []).length).toBe(1);
    expect(topBar).not.toContain("Ctrl+Alt+Del");
    expect(remoteBar).not.toContain("Audio Mixer");
  });

  it("keeps the controls dropped in 1.24.10 in the More menu, and off the bars", async () => {
    const page = await readPage();
    const topBar = between(page, 'className="rd-top-bar', "{mobile && controlsOpen");
    const menu = between(page, 'className={`rd-more-menu ', "{mobile && controlsOpen");
    for (const item of ["Pop out", "Pop-out (PiP)", "Preview", "Reset zoom", "WebRTC", "VNC", "Priority: ", "Bottom margin", "2 in (190 px)"]) {
      expect(menu, item).toContain(item);
    }
    expect(menu).toContain("max={BOTTOM_MARGIN_MAX_PX}");
    const remoteBar = between(page, 'className="rd-remote-bar', 'className="desktop-scroll-room');
    for (const removed of ["Bottom margin", "2 in", "Pop out", "Pop-out (PiP)", "Reset zoom", "Priority", "Preview"]) {
      expect(remoteBar).not.toContain(removed);
    }
    expect(topBar).not.toContain('label="Fit"');
  });

  it("moves the status and problem pills onto the player as a floating overlay", async () => {
    const page = await readPage();
    const topBar = between(page, 'className="rd-top-bar', "{mobile && controlsOpen");
    expect(topBar).not.toContain("problemPills.map");
    const overlay = between(page, 'className="rd-stage-overlay"', 'className="rd-overlay-br"');
    expect(overlay).toContain('className="rd-overlay-tr"');
    expect(overlay).toContain("problemPills.map");
    expect(overlay).toContain("liveViewerStatusLabel({");
    expect(overlay).toContain("Click to unmute audio");
    expect(page).toContain("{theaterMode || mobile || !popout ? null : (");
    expect(page).not.toContain('className="desktop-zoom-bar"');
  });

  it("styles the bars as comfortable icon chips with a tighter size on narrow windows", async () => {
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(css).toMatch(/\.rd-chip \{[^}]*height:\s*2\.25rem/s);
    expect(css).toMatch(/@media \(max-width: 1500px\) \{[^}]*\.rd-chip \{[^}]*padding:\s*0 0\.4rem/s);
    expect(css).toMatch(/\.desktop-toolbar \.rd-chip,\s*\.desktop-toolbar \.rd-chip-field \.input \{[^}]*font-size:\s*0\.6875rem/s);
    expect(css).toMatch(/\.rd-stage-overlay \{[^}]*pointer-events:\s*none/s);
    expect(css).toMatch(/\.desktop-page\.rd-player-first > \.rd-top-bar \{[^}]*order:\s*-1/s);
    expect(css).toMatch(/\.desktop-page\.rd-player-first > \.rd-remote-bar \{[^}]*order:\s*2/s);
  });

  it("sizes each preview tile to its image, with no empty space above or below", async () => {
    const page = await readPage();
    expect(page).toContain('className="absolute inset-0 z-10 flex items-stretch overflow-hidden"');
    expect(page).toContain('className="absolute inset-0 h-full w-full object-contain"');
    expect(page).toContain("style={{ flex: `${(item.width || 16) / (item.height || 9)} 1 0` }}");
    expect(page).toContain('className="relative h-full min-w-0 overflow-hidden bg-[#10161f]"');
  });

  it("shows only the selected display in the preview when one display is picked", async () => {
    const page = await readPage();
    expect(page).toContain('const hidden = monitor !== "all" && previewTiles.some((row) => row.item.id === monitor) && item.id !== monitor;');
    expect(page).toContain("if (hidden) return null;");
  });

  it("fits the single-display player to the height left below the header and the view bar", () => {
    const wide = playerFitSize({ containerWidth: 1675, availableHeight: 1080 - 126 - 190, aspect: 16 / 9 });
    expect(wide).toEqual({ width: 1358, height: 764 });
    const narrow = playerFitSize({ containerWidth: 1028, availableHeight: 768 - 126 - 190, aspect: 16 / 9 });
    expect(narrow).toEqual({ width: 803, height: 452 });
    for (const [containerWidth, availableHeight] of [[1582, 811], [1000, 811], [640, 900], [1121, 461], [4000, 300]]) {
      const size = playerFitSize({ containerWidth, availableHeight, aspect: 16 / 9 });
      expect(size.width).toBeLessThanOrEqual(containerWidth);
      expect(size.height).toBeLessThanOrEqual(availableHeight);
      expect(Math.abs(size.width / size.height - 16 / 9)).toBeLessThan(0.005);
    }
  });

  it("keeps the dual-view stage at the combined display aspect and inside the available height", () => {
    const dual = playerFitSize({ containerWidth: 1675, availableHeight: 811, aspect: 3840 / 1080 });
    expect(Math.abs(dual.width / dual.height - 3840 / 1080)).toBeLessThan(0.01);
    expect(dual.height).toBeLessThanOrEqual(811);
  });

  it("removes the stage frame and the preview padding, gap and borders on the desktop tab", async () => {
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain('className={`${mobile ? "panel" : ""} desktop-stage relative');
    expect(page).toContain('className="absolute inset-0 z-10 flex items-stretch overflow-hidden">');
    expect(page).toContain('className="relative h-full min-w-0 overflow-hidden bg-[#10161f]"');
    expect(page).not.toContain('"relative min-w-[280px] flex-1 overflow-hidden rounded border border-[#3d4b61] bg-[#10161f]"');
    expect(page).toContain("setStageTop(Math.round(node.getBoundingClientRect().top + scrollOffsetAbove(node)));");
  });

  it("theater mode puts the player first and fits it above the bottom margin measured from its own top", async () => {
    const page = await readPage();
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(page).toContain('${theaterMode ? "rd-theater" : ""}');
    expect(page).toContain("const measureStageTop = useCallback(() => {");
    expect(page).toContain('window.addEventListener("resize", measureStageTop);');
    expect(css).toMatch(/\.desktop-page\.rd-player-first\.rd-theater > \.desktop-stage \{[^}]*order:\s*0/s);
    expect(css).toMatch(/\.desktop-page\.rd-player-first\.rd-theater > \.rd-top-bar \{[^}]*order:\s*1/s);
    const viewport = 1080;
    const stageTop = 57;
    const bottomMargin = 190;
    const size = playerFitSize({ containerWidth: 1897, availableHeight: viewport - stageTop - bottomMargin, aspect: 16 / 9 });
    expect(stageTop + size.height).toBeLessThanOrEqual(viewport - bottomMargin);
    expect(Math.abs(size.width / size.height - 16 / 9)).toBeLessThan(0.005);
    expect(size.width).toBeLessThan(1897);
  });

  it("bumps the app and streamer to 1.24.11", async () => {
    expect(APP_VERSION).toBe("1.24.11");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    expect(version).toContain('Number = "1.24.11"');
  });
});
