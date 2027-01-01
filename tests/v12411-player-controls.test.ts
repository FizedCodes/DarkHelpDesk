import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { hostViewerPrefsSchema } from "../server/src/viewerPrefs.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readPage(): Promise<string> {
  return readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
}

function block(text: string, startMarker: string, endMarker: string): string {
  const start = text.indexOf(startMarker);
  expect(start, startMarker).toBeGreaterThanOrEqual(0);
  const end = text.indexOf(endMarker, start + startMarker.length);
  expect(end, endMarker).toBeGreaterThan(start);
  return text.slice(start, end);
}

describe("v1.24.11 player controls", () => {
  it("makes Fit a Theater toggle that sizes the player to the fit and saves per host", async () => {
    const page = await readPage();
    expect(page).not.toContain('label="Fit"');
    expect(page).toContain('label="Theater"');
    const toggle = block(page, "const toggleTheaterPlayer = () => {", "const orderedMonitors");
    expect(toggle).toContain("setTheaterPlayerMode(next);");
    expect(toggle).toContain("saveViewerPrefs(selected.id, { theaterPlayer: next })");
    expect(page).toContain("const stageSize = theaterLayout");
    expect(page).toContain('if (typeof prefs.theaterPlayer === "boolean") setTheaterPlayerMode(prefs.theaterPlayer);');
  });

  it("keeps Theater to client-side sizing: no stream, encode or keyframe calls", async () => {
    const page = await readPage();
    const toggle = block(page, "const toggleTheaterPlayer = () => {", "const orderedMonitors");
    for (const forbidden of ["requestZoomKeyframe", "requestKeyframe", "webrtcRef", "rfbRef", "api<", "api(", "setQuality", "setFps", "setMonitor("]) {
      expect(toggle, forbidden).not.toContain(forbidden);
    }
  });

  it("resizing while Theater is on leaves Theater and starts from the size on screen", async () => {
    const page = await readPage();
    const start = block(page, "const startPlayerResize", "const movePlayerResize");
    expect(start).toContain("if (theaterPlayer) {");
    expect(start).toContain("setTheaterPlayerMode(false);");
    expect(start).toContain("const startWidth = stage.getBoundingClientRect().width;");
  });

  it("shows one display as a static friendly-name chip and two or more as a picker", async () => {
    const page = await readPage();
    expect(page).toContain('monitorBoxes.length === 1 ? (');
    expect(page).toContain('className="rd-chip rd-chip-static"');
    expect(page).toContain('aria-label="Display"');
    expect(page).toContain("{monitorButtonLabel(item, index)}");
    expect(page).toContain('<option value="side">Side-by-side</option>');
    expect(page).toContain("applyDisplayChoice(event.target.value)");
    expect(page).toContain('<option value="native">Native layout</option>');
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(css).toMatch(/\.rd-chip\.rd-chip-static:hover \{[^}]*cursor:\s*default/s);
    const names = await readFile(path.join(root, "client/src/desktopUi.ts"), "utf8");
    expect(names).toContain('return `Laptop screen (${vendor})`;');
  });

  it("puts every control dropped in 1.24.10 in the More menu, and closes it on outside click or Escape", async () => {
    const page = await readPage();
    expect(page).toContain('icon="more"');
    expect(page).toContain('label="More"');
    expect(page).toContain("const onPointerDown = (event: Event) => {");
    expect(page).toContain('document.addEventListener("pointerdown", onPointerDown);');
    expect(page).toContain('if (event.key === "Escape") setMoreOpen(false);');
    const menu = block(page, "<div className={`rd-more-menu ", "{mobile && controlsOpen");
    expect(menu).toContain("requestPictureInPicture");
    expect(menu).toContain("holdVisibleFrame();");
    expect(menu).toContain("requestZoomKeyframe(selectedMonitorIndex);");
    expect(menu).toContain("setPriorityMode(mode)");
    expect(menu).toContain("setEngine(\"vnc\")");
    expect(menu).toContain("onClick={() => void loadPreview()}");
    expect(menu).toContain("saveViewerPrefs(selected.id, { bottomMargin: next, splitRatio, fitMode })");
    expect(menu).toContain("setBottomMargin(BOTTOM_MARGIN_PRESET_PX);");
    expect(menu).toContain("2 in (190 px)");
    expect(menu).toContain("max={BOTTOM_MARGIN_MAX_PX}");
  });

  it("keeps the connecting loader on top of the player, not above it", async () => {
    const page = await readPage();
    const stageAt = page.indexOf("ref={stageRef}");
    const loaderAt = page.indexOf('className="desktop-stage-loader"');
    const overlayAt = page.indexOf('className="rd-stage-overlay"');
    expect(stageAt).toBeGreaterThan(0);
    expect(loaderAt).toBeGreaterThan(stageAt);
    expect(overlayAt).toBeGreaterThan(loaderAt);
    expect(page).not.toContain('<div className="desktop-stage-loader rd-status-row">');
  });

  it("fills the player with the preview tiles at the live aspect, using the live display list", async () => {
    const page = await readPage();
    expect(page).toContain("const liveMonitorIds = new Set(monitors.map((row) => row.id));");
    expect(page).toContain("const previewTiles = matchedPreviewEntries.length > 0 ? matchedPreviewEntries : previewEntries;");
    expect(page).toContain("const previewOnlyAspect = !live && monitors.length === 0 && previewTiles.length > 0");
    expect(page).toContain("const stageAspect = previewOnlyAspect ?? (singleStageView");
    expect(page).toContain('className="absolute inset-0 z-10 flex items-stretch overflow-hidden"');
  });

  it("stores the theater flag in both the server schema and the client type", async () => {
    expect(hostViewerPrefsSchema.parse({ theaterPlayer: true })).toEqual({ theaterPlayer: true });
    expect(hostViewerPrefsSchema.parse({ theaterPlayer: false })).toEqual({ theaterPlayer: false });
    const client = await readFile(path.join(root, "client/src/viewerPrefs.ts"), "utf8");
    expect(client).toContain("theaterPlayer?: boolean;");
    expect(client).toContain("data.prefs.theaterPlayer != null");
  });
});
