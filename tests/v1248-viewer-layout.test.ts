import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import { AdaptiveJitterBuffer, concealHeldSample, jitterTargetMs, shouldResyncAudio } from "../client/src/audioJitter.js";
import { PCM_WORKLET_JITTER_SOURCE } from "../client/src/webrtcAudio.js";
import {
  BOTTOM_MARGIN_PRESET_PX,
  THEATER_BOTTOM_RESERVE_PX,
  ZOOM_ENCODE_DEBOUNCE_MS,
  desktopPageFooterPx,
  desktopPageScrollSpacerPx,
  desktopScrollRoomPx,
  playerBottomReservePx,
  displayOverallFps,
  formatLiveStats,
  holdLastDecodedFrame,
  holdProblemPills,
  shouldRequestZoomEncode,
  playerFitSize,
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
    expect(css).toMatch(/\.desktop-page\.rd-player-first > \.rd-top-bar \{[^}]*order:\s*-1/s);
    expect(css).toMatch(/\.desktop-page\.rd-player-first > \.rd-remote-bar \{[^}]*order:\s*2/s);
    expect(css).not.toMatch(/\.desktop-toolbar[^{]*\{[^}]*position:\s*sticky/s);
    expect(css).not.toMatch(/\.rd-status-row[^{]*\{[^}]*position:\s*sticky/s);
    expect(layout).toContain('onDesktop && !compactChrome ? "relative" : "sticky top-0"');
    expect(layout).toContain("rd-page-scroll overflow-y-auto");
    expect(layout).toContain('onDesktop && !compactChrome ? "overflow-visible"');
    expect(page).toContain("Zoom mode");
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
    expect(page).toContain("playerFitSize");
    expect(page).not.toContain("!mobile && !theaterMode && (monitor !== \"all\"");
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

  it("moves problem stats into red pills with tooltips and a 2 s clear hold", async () => {
    const pills = viewerProblemPills({
      encodePath: "NVENC CPU",
      monitorPaths: { "1": "SW" },
      slowBy: "their CPU",
      decodeErrors: 3,
      gap: 5,
      lagMs: 140,
      rttMs: 180,
    });
    expect(pills.map((pill) => pill.label)).toEqual([
      "SW encoding",
      "Slowed by their CPU",
      "Errors 3",
      "Frame gaps 5",
      "Lag 140 ms",
      "High ping 180 ms",
    ]);
    expect(pills.every((pill) => pill.title.length > 20)).toBe(true);
    expect(viewerProblemPills({ slowBy: "none", lagMs: 100, rttMs: 150, decodeErrors: 0, gap: 0 })).toEqual([]);
    expect(viewerProblemPills({ slowBy: "our streamer" })[0]?.label).toBe("Slowed by our streamer");
    expect(viewerProblemPills({ slowBy: "their network" })[0]?.label).toBe("Slowed by their network");
    expect(viewerProblemPills({ slowBy: "their network", networkRttMs: 33, streamRttMs: 420 })[0]?.label).toBe("Slowed by streamer/pipeline delay");
    expect(viewerProblemPills({ networkRttMs: 33, streamRttMs: 420, rttMs: 420 })).toEqual([]);
    const green = formatLiveStats(30, 2.5, "H.264", {
      viewerLayout: true,
      encodePath: "SW",
      capturePath: "DXGI",
      received: 10,
      decoded: 9,
      decodeErrors: 3,
      gap: 5,
      lagMs: 140,
      slowBy: "their network",
    });
    expect(green).toContain("30 FPS");
    expect(green).toContain("2.5 Mbps");
    expect(green).toContain("H.264");
    expect(green).toContain("SW");
    expect(green).toContain("DXGI");
    expect(green).toContain("rx 10");
    expect(green).toContain("dec 9");
    expect(green).not.toContain("Errors");
    expect(green).not.toContain("Frame gaps");
    expect(green).not.toContain("Lag ");
    expect(green).not.toContain("High ping");
    expect(green).not.toContain("Slowed by");
    const held = holdProblemPills(pills, [], {}, 1000);
    expect(held.pills).toHaveLength(6);
    expect(holdProblemPills(held.pills, [], held.clearedAt, 2999).pills).toHaveLength(6);
    expect(holdProblemPills(held.pills, [], held.clearedAt, 3000).pills).toHaveLength(0);
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(page).toContain("status-pill-problem");
    expect(page).toContain("title={pill.title}");
    expect(page).toContain("desktop-monitor-tile-problem");
    expect(page).toContain("PROBLEM_PILL_HOLD_MS");
    expect(css).toContain(".status-pill-problem");
    expect(css).toContain(".desktop-monitor-tile-problem");
  });

  it("uses no page scroll spacer and pins theater chrome via layout inset instead", () => {
    expect(BOTTOM_MARGIN_PRESET_PX).toBe(190);
    expect(desktopScrollRoomPx(190, 900)).toBe(0);
    expect(desktopPageFooterPx(190)).toBe(0);
    expect(desktopPageScrollSpacerPx({ theater: false, bottomMargin: 190 })).toBe(0);
    expect(desktopPageScrollSpacerPx({ theater: true, bottomMargin: 190 })).toBe(0);
    expect(THEATER_BOTTOM_RESERVE_PX).toBe(50);
    expect(playerBottomReservePx({ theater: true, bottomMargin: 190 })).toBe(0);
    expect(playerBottomReservePx({ theater: false, bottomMargin: 190 })).toBe(190);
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

  it("fades concealment to silence and never loops the last chunk", () => {
    expect(concealHeldSample(0.8, 20)).toBeGreaterThan(0);
    expect(concealHeldSample(0.8, 60)).toBe(0);
    let held = 0.8;
    for (let ms = 0; ms <= 80; ms += 1) {
      held = concealHeldSample(held, ms);
      if (ms >= 60) expect(held).toBe(0);
    }
    const buffer = new AdaptiveJitterBuffer(48000);
    buffer.primed = true;
    buffer.holdL = 0.7;
    buffer.holdR = 0.7;
    const heard: number[] = [];
    for (let i = 0; i < 48000 * 0.08; i += 1) heard.push(buffer.pullFrame().left);
    expect(heard.slice(Math.ceil(48000 * 0.06)).every((sample) => sample === 0)).toBe(true);
    expect(jitterTargetMs(2, 40)).toBeLessThanOrEqual(80);
    expect(jitterTargetMs(40, 300)).toBeGreaterThan(80);
    expect(jitterTargetMs(4, 306)).toBeGreaterThan(80);
  });

  it("trims viewer overflow in place and resyncs only after a 1 s stall, at most every 10 s", () => {
    expect(PCM_WORKLET_JITTER_SOURCE).toContain("trimHead(excess)");
    expect(PCM_WORKLET_JITTER_SOURCE).not.toContain("this.overflowMs");
    const clock = { sampleRate: 48000, currentTime: 1 };
    class FakeProcessor {
      port = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        messages: [] as unknown[],
        postMessage(msg: unknown) {
          this.messages.push(msg);
        },
      };
    }
    type Worklet = { port: FakeProcessor["port"]; process: (inputs: unknown, outputs: Float32Array[][]) => boolean; queuedSamples: number; trims: number };
    const registry: Record<string, new () => Worklet> = {};
    const load = new Function("clock", "AudioWorkletProcessor", "registerProcessor", `with (clock) { ${PCM_WORKLET_JITTER_SOURCE} }`);
    load(clock, FakeProcessor, (name: string, cls: new () => Worklet) => {
      registry[name] = cls;
    });
    const Processor = registry["dhd-pcm-jitter"]!;
    const packet = new Float32Array(960 * 2).fill(0.4);
    const resyncCount = (worklet: Worklet) => worklet.port.messages.filter((msg) => Boolean(msg && (msg as { resync?: boolean }).resync)).length;

    const overflowing = new Processor();
    for (let i = 0; i < 40; i += 1) overflowing.port.onmessage?.({ data: packet });
    expect(overflowing.trims).toBeGreaterThan(0);
    expect(resyncCount(overflowing)).toBe(0);
    expect(overflowing.queuedSamples).toBeGreaterThan(0);
    expect(overflowing.queuedSamples).toBeLessThanOrEqual(Math.round(48000 * 0.3) * 2);

    const worklet = new Processor();
    let t = 1;
    const quantum = 128;
    const run = (seconds: number, feed: () => void) => {
      const end = t + seconds;
      let nextFeed = t;
      while (t < end) {
        if (t >= nextFeed - 1e-9) {
          feed();
          nextFeed += 0.02;
        }
        clock.currentTime = t;
        worklet.process([], [[new Float32Array(quantum), new Float32Array(quantum)]]);
        t += quantum / 48000;
      }
    };
    const real = () => worklet.port.onmessage?.({ data: packet });
    const silent = () => worklet.port.onmessage?.({ data: new Float32Array(0) });
    for (let i = 0; i < 4; i += 1) real();
    run(2, silent);
    expect(resyncCount(worklet)).toBe(1);
    for (let i = 0; i < 4; i += 1) real();
    run(8, silent);
    expect(resyncCount(worklet)).toBe(1);
    run(1.5, silent);
    expect(resyncCount(worklet)).toBe(2);
  });

  it("keeps the audio resync guard and reports to the host every 10 s", async () => {
    expect(shouldResyncAudio({ concealMs: 1500, playbackStuckMs: 0, packetsArriving: true, sinceLastResyncMs: 5000 })).toBe(false);
    expect(shouldResyncAudio({ concealMs: 900, playbackStuckMs: 0, packetsArriving: true, sinceLastResyncMs: 20000 })).toBe(false);
    expect(shouldResyncAudio({ concealMs: 1500, playbackStuckMs: 0, packetsArriving: true, sinceLastResyncMs: 10000 })).toBe(true);
    expect(shouldResyncAudio({ concealMs: 0, playbackStuckMs: 1200, packetsArriving: true, sinceLastResyncMs: 10000 })).toBe(true);
    expect(shouldResyncAudio({ concealMs: 1500, playbackStuckMs: 0, packetsArriving: false, sinceLastResyncMs: 10000 })).toBe(false);
    const audio = await readFile(path.join(root, "client/src/webrtcAudio.ts"), "utf8");
    expect(audio).toContain('console.info("audio resync")');
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    expect(session).toContain("audioReport: true");
    expect(session).toContain("Date.now() - audioReportAt >= 10000");
  });

  it("bumps the viewer to 1.24.18", async () => {
    expect(APP_VERSION).toBe("1.24.24");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    expect(version).toContain('Number = "1.24.24"');
  });

  it("keeps the player under the viewport minus the bottom margin and the controls in two bars", async () => {
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain("playerBottomReservePx({ theater: theaterLayout, bottomMargin })");
    expect(page).toContain("availableHeight: playerAvailableHeight");
    const capped = playerFitSize({ containerWidth: 1600, availableHeight: 900 - 190, aspect: 16 / 9 });
    expect(capped.height).toBeLessThanOrEqual(710);
    expect(capped.height).toBeGreaterThan(600);
    const topBar = page.slice(page.indexOf("className=\"rd-top-bar"), page.indexOf("{mobile && controlsOpen"));
    for (const label of ["Refresh", "Zoom mode", "Fullscreen", "FPS", "Audio Mixer", "Theater"]) {
      expect(topBar).toContain(label);
    }
    expect(topBar).toContain("Zoom bindings");
    expect(topBar).toContain("Reset to default (Ctrl)");
    expect(topBar).not.toContain('label="Zoom in"');
    expect(topBar).not.toContain('label="Zoom out"');
    expect(topBar).not.toContain('label="Single"');
    expect(topBar).not.toContain('label="Dual"');
    const remoteBar = page.slice(page.indexOf('className="rd-remote-bar'), page.indexOf("{sideBySide && !mobile && !theaterLayout"));
    for (const label of ["Grab Screenshot", "Quality", "Clipboard", "Ctrl+Alt+Del", "Click to track", "Mic", "Desktop audio", "View-Only"]) {
      expect(remoteBar).toContain(label);
    }
    expect(remoteBar).not.toContain("Audio Mixer");
    expect(topBar).not.toContain("Ctrl+Alt+Del");
  });

  it("scrolls the page on a plain wheel and zooms only with Ctrl or Zoom mode", async () => {
    const zoom = await readFile(path.join(root, "client/src/components/ZoomViewport.tsx"), "utf8");
    expect(zoom).toContain("wheelZoomModifierActive(event, wheelModifierRef.current, wheelZoomRef.current)");
    expect(zoom).toContain("if (isInteractiveTarget(event.target)) return;");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect((page.match(/wheelZoom=\{zoomMode\}/g) ?? []).length).toBe(3);
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    expect(session).toContain("if (!wheel.shiftKey) return;");
  });

  it("drags the side-by-side split from the handle and keeps it per host", async () => {
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const handle = page.slice(page.indexOf('className="side-split-handle"'), page.indexOf('onDoubleClick', page.indexOf('className="side-split-handle"')));
    expect(handle).toContain("onPointerMove");
    expect(handle).toContain("setSplitRatio(clampSplitRatio(");
    expect(handle).toContain("saveViewerPrefs(selected.id, { splitRatio, fitMode })");
    expect(page).toContain("setSplitRatio(clampSplitRatio(prefs.splitRatio))");
  });
});
