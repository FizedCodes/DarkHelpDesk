import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import { AdaptiveJitterBuffer, concealHeldSample, jitterTargetMs, shouldResyncAudio } from "../client/src/audioJitter.js";
import {
  BOTTOM_MARGIN_PRESET_PX,
  ZOOM_ENCODE_DEBOUNCE_MS,
  desktopScrollRoomPx,
  displayOverallFps,
  holdLastDecodedFrame,
  holdProblemPills,
  shouldRequestZoomEncode,
  singleMonitorStageSize,
  stageAspectErrorPx,
  viewerProblemPills,
} from "../client/src/desktopUi.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("v1.24.8 viewer layout, scroll room, and zoom hold", () => {
  it("puts the player before the desktop controls and keeps those bars unstuck", async () => {
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    const layout = await readFile(path.join(root, "client/src/components/Layout.tsx"), "utf8");
    expect(page).toContain("rd-player-first");
    expect(css).toContain(".desktop-page.rd-player-first > .desktop-stage");
    expect(css).toMatch(/\.desktop-page\.rd-player-first > \.desktop-stage \{[^}]*order:\s*1/s);
    expect(css).toMatch(/\.desktop-page\.rd-player-first > :not\(\.desktop-stage\) \{[^}]*order:\s*2/s);
    expect(css).not.toMatch(/\.desktop-toolbar[^{]*\{[^}]*position:\s*sticky/s);
    expect(css).not.toMatch(/\.rd-status-row[^{]*\{[^}]*position:\s*sticky/s);
    expect(layout).toContain('onDesktop && !compactChrome ? "relative" : "sticky top-0"');
    expect(layout).toContain("rd-page-scroll overflow-y-auto");
    expect(layout).toContain('onDesktop && !compactChrome ? "overflow-visible"');
    expect(page).toContain("desktop-zoom-bar");
    expect(page).toContain("Zoom in");
    expect(page).not.toContain("friend PC");
  });

  it("sizes the stage to the video aspect and splits problem stats into red pills", async () => {
    const boxes = [
      { videoWidth: 1920, videoHeight: 1080, boxWidth: 1600, boxHeight: 700 },
      { videoWidth: 1920, videoHeight: 1080, boxWidth: 981, boxHeight: 900 },
      { videoWidth: 1366, videoHeight: 768, boxWidth: 1280, boxHeight: 640 },
      { videoWidth: 1280, videoHeight: 1024, boxWidth: 1400, boxHeight: 900 },
      { videoWidth: 1080, videoHeight: 1920, boxWidth: 1000, boxHeight: 800 },
    ];
    for (const box of boxes) {
      const size = singleMonitorStageSize(box);
      expect(stageAspectErrorPx(size.width, size.height, box.videoWidth, box.videoHeight)).toBeLessThanOrEqual(1);
      expect(size.width).toBeLessThanOrEqual(box.boxWidth);
      expect(size.height).toBeLessThanOrEqual(box.boxHeight);
    }
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(page).toContain("desktop-stage-single");
    expect(page).toContain("singleMonitorStageSize");
    expect(page).toContain("marginLeft: \"auto\"");
    expect(css).toMatch(/\.desktop-page\.rd-player-first > \.desktop-stage\.desktop-stage-single \{[^}]*min-width:\s*0/s);
    expect(css).toMatch(/\.desktop-stage-single \.desktop-viewer-canvas[\s\S]*?object-fit:\s*fill/);
    expect(css).not.toMatch(/\.desktop-stage-single[^{]*\{[^}]*min-width:\s*[1-9]/s);
    const pills = viewerProblemPills({
      encodePath: "SW",
      slowBy: "their network",
      decodeErrors: 2,
      gap: 4,
      lagMs: 180,
      rttMs: 210,
    });
    expect(pills.map((pill) => pill.id)).toEqual(["sw", "slow", "errors", "gaps", "lag", "ping"]);
    const held = holdProblemPills(pills, [], {}, 1000);
    expect(held.pills).toHaveLength(6);
    expect(holdProblemPills(pills, [], held.clearedAt, 4000).pills).toHaveLength(0);
    expect(displayOverallFps(42, { 0: 0 })).toBe(42);
  });

  it("adds bottom scroll room from the saved margin so the player can clear the burned-in strip", () => {
    expect(BOTTOM_MARGIN_PRESET_PX).toBe(190);
    expect(desktopScrollRoomPx(190, 900)).toBe(710);
    expect(desktopScrollRoomPx(0, 900)).toBe(900);
    expect(desktopScrollRoomPx(190, 100)).toBe(190);
  });

  it("debounces zoom encode requests and holds the last full-resolution frame", async () => {
    expect(ZOOM_ENCODE_DEBOUNCE_MS).toBe(300);
    expect(shouldRequestZoomEncode({ now: 1200, lastInputAt: 1000 })).toBe(false);
    expect(shouldRequestZoomEncode({ now: 1300, lastInputAt: 1000 })).toBe(true);
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    expect(page).toContain("ZOOM_ENCODE_DEBOUNCE_MS");
    expect(page).toContain("holdLastDecodedFrame");
    expect(page).toContain('reason: "zoom"');
    expect(page).toContain("monitorIndex");
    expect(page).not.toContain('send({ type: "keyframe" })');
    expect(session).toContain("imageSmoothingQuality = \"high\"");
    expect(session).toContain("dhd-frame");
    const source = { width: 1920, height: 1080 } as CanvasImageSource & { width: number; height: number };
    const hold = {
      width: 0,
      height: 0,
      getContext() {
        return {
          imageSmoothingEnabled: false,
          imageSmoothingQuality: "low",
          drawImage() {
            drawn = true;
          },
        };
      },
    } as unknown as HTMLCanvasElement;
    let drawn = false;
    expect(holdLastDecodedFrame(source, hold)).toBe(true);
    expect(hold.width).toBe(1920);
    expect(hold.height).toBe(1080);
    expect(drawn).toBe(true);
  });

  it("fades concealment to silence and resyncs a stuck audio buffer", () => {
    expect(concealHeldSample(0.8, 20)).toBeGreaterThan(0);
    expect(concealHeldSample(0.8, 60)).toBe(0);
    const buffer = new AdaptiveJitterBuffer(48000);
    buffer.primed = true;
    buffer.holdL = 0.7;
    buffer.holdR = 0.7;
    for (let i = 0; i < 48000 * 0.6; i += 1) buffer.pullFrame();
    expect(Math.abs(buffer.holdL)).toBe(0);
    expect(buffer.resyncs).toBeGreaterThan(0);
    expect(shouldResyncAudio({ concealMs: 600, underrunMs: 0, overflowMs: 0, playbackStuckMs: 0, packetsArriving: true })).toBe(true);
    expect(jitterTargetMs(2, 40)).toBeLessThanOrEqual(80);
    expect(jitterTargetMs(40, 300)).toBeGreaterThan(80);
  });

  it("bumps the viewer to 1.24.8", async () => {
    expect(APP_VERSION).toBe("1.24.8");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    expect(version).toContain('Number = "1.24.8"');
  });
});
