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

describe("v1.24.10 Remote Desktop layout repair", () => {
  it("renders each control exactly once, inside the view bar or the connection bar", async () => {
    const page = await readPage();
    const viewBar = between(page, 'className="rd-top-bar', "{mobile && controlsOpen");
    const connectionBar = between(page, 'className="rd-remote-bar', 'className="desktop-scroll-room');
    for (const label of ["Refresh displays", "Zoom out", "Zoom in", "Fit to window", "Zoom mode", "Grab Screenshot", "Audio Mixer", "Quality", "FPS"]) {
      expect(viewBar).toContain(label);
      expect(connectionBar).not.toContain(label);
    }
    for (const label of ["Connect", "Disconnect", "Clipboard", "Ctrl+Alt+Del", "Toggle ${formatHotkey(hotkey)}", "Click to track"]) {
      expect(connectionBar).toContain(label);
      expect(viewBar).not.toContain(label);
    }
    expect((page.match(/setClipboardOpen\(\(prev\) => !prev\)/g) ?? []).length).toBe(2);
    expect((viewBar.match(/setMixerOpen\(true\)/g) ?? []).length).toBe(1);
  });

  it("keeps the desktop status pills in the view bar and drops the page heading on the in-app tab", async () => {
    const page = await readPage();
    const viewBar = between(page, 'className="rd-top-bar', "{mobile && controlsOpen");
    expect(viewBar).toContain("problemPills.map");
    expect(viewBar).toContain("liveStats ?");
    expect(page).toContain("{theaterMode || mobile || !popout ? null : (");
    expect(page).not.toContain('className="desktop-zoom-bar"');
  });

  it("gives the connection bar the toolbar styling and a single row of compact buttons", async () => {
    const page = await readPage();
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(page).toContain('className="rd-remote-bar desktop-toolbar flex flex-wrap items-center gap-1.5"');
    expect(css).toMatch(/\.desktop-toolbar button,\s*\.desktop-toolbar a,\s*\.desktop-toolbar \.input,\s*\.desktop-toolbar select \{[^}]*font-size:\s*0\.75rem/s);
    expect(css).toMatch(/\.desktop-toolbar \.btn \{[^}]*white-space:\s*nowrap/s);
    expect(css).not.toContain(".desktop-zoom-bar");
  });

  it("sizes each preview tile to its image, with no empty space above or below", async () => {
    const page = await readPage();
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(page).toContain('className="absolute inset-0 z-10 flex items-start overflow-x-auto overflow-y-hidden"');
    expect(page).toContain('className="absolute inset-0 h-full w-full object-contain"');
    expect(page).toContain("aspectRatio: `${item.width || 16} / ${item.height || 9}`");
    expect(css).toMatch(/\.desktop-page\.rd-player-first > \.rd-top-bar \{[^}]*order:\s*-1/s);
    expect(css).toMatch(/\.desktop-page\.rd-player-first > \.rd-remote-bar \{[^}]*order:\s*2/s);
  });

  it("shows only the selected display in the preview when one display is picked", async () => {
    const page = await readPage();
    expect(page).toContain('const hidden = monitor !== "all" && all.some((row) => row.id === monitor) && item.id !== monitor;');
    expect(page).toContain("if (hidden) return null;");
  });

  it("fits the single-display player as an exact 16:9 rectangle inside the available height", () => {
    const wide = playerFitSize({ containerWidth: 1675, availableHeight: 1080 - 79 - 190, aspect: 16 / 9 });
    expect(wide).toEqual({ width: 1440, height: 810 });
    const narrow = playerFitSize({ containerWidth: 1028, availableHeight: 768 - 117 - 190, aspect: 16 / 9 });
    expect(narrow).toEqual({ width: 816, height: 459 });
    for (const [containerWidth, availableHeight] of [[1582, 811], [1000, 811], [640, 900], [1121, 461], [4000, 300]]) {
      const size = playerFitSize({ containerWidth, availableHeight, aspect: 16 / 9 });
      expect(size.width).toBeLessThanOrEqual(containerWidth);
      expect(size.height).toBeLessThanOrEqual(availableHeight);
      expect(size.width * 9).toBe(size.height * 16);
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
    expect(page).toContain('className="absolute inset-0 z-10 flex items-start overflow-x-auto overflow-y-hidden">');
    expect(page).toContain('className="relative min-w-0 flex-1 self-start overflow-hidden bg-[#10161f]"');
    expect(page).not.toContain('"relative min-w-[280px] flex-1 overflow-hidden rounded border border-[#3d4b61] bg-[#10161f]"');
    expect(page).toContain("const measure = () => setViewBarHeight(node.offsetHeight);");
  });

  it("theater mode puts the player first and fits it above the bottom margin measured from its own top", async () => {
    const page = await readPage();
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(page).toContain('${theaterMode ? "rd-theater" : ""}');
    expect(page).toContain("const measureStageTop = useCallback(() => {");
    expect(page).toContain("setStageTop(Math.round(node.getBoundingClientRect().top + scrollOffsetAbove(node)));");
    expect(page).toContain('window.addEventListener("resize", measureStageTop);');
    expect(css).toMatch(/\.desktop-page\.rd-player-first\.rd-theater > \.desktop-stage \{[^}]*order:\s*0/s);
    expect(css).toMatch(/\.desktop-page\.rd-player-first\.rd-theater > \.rd-top-bar \{[^}]*order:\s*1/s);
    const viewport = 1080;
    const stageTop = 60;
    const bottomMargin = 190;
    const size = playerFitSize({ containerWidth: 1897, availableHeight: viewport - stageTop - bottomMargin, aspect: 16 / 9 });
    expect(stageTop + size.height).toBeLessThanOrEqual(viewport - bottomMargin);
    expect(size.width * 9).toBe(size.height * 16);
    expect(size.width).toBeLessThan(1897);
  });

  it("bumps the app and streamer to 1.24.10", async () => {
    expect(APP_VERSION).toBe("1.24.10");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    expect(version).toContain('Number = "1.24.10"');
  });
});
