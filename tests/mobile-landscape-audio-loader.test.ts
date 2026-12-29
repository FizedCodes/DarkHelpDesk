import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DESKTOP_STAGES, StageLoader, stageFromPercent } from "../client/src/components/StageLoader.js";
import {
  isMobileLandscapeViewport,
  isMobileViewport,
  MOBILE_LANDSCAPE_MEDIA_QUERY,
  MOBILE_SHELL_MEDIA_QUERY,
} from "../client/src/mobileShell.js";
import { canCreateMediaStreamDestination, connectGainThroughHtmlAudio } from "../client/src/webrtcAudio.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function fakeGain() {
  const connected: unknown[] = [];
  return {
    connected,
    connect(node: unknown) {
      connected.push(node);
    },
    disconnect() {
      connected.length = 0;
    },
  };
}

function fakeAudio() {
  return {
    srcObject: null as unknown,
    paused: true,
    removed: false,
    play() {
      this.paused = false;
      return Promise.resolve();
    },
    pause() {
      this.paused = true;
    },
    remove() {
      this.removed = true;
    },
  };
}

describe("phone landscape shell, iOS audio bypass, and StageLoader", () => {
  it("keeps coarse-pointer landscape phones in mobile mode and leaves desktop viewports alone", () => {
    expect(isMobileViewport({ width: 390, height: 844, pointer: "coarse" })).toBe(true);
    expect(isMobileViewport({ width: 844, height: 390, pointer: "coarse" })).toBe(true);
    expect(isMobileLandscapeViewport({ width: 844, height: 390, pointer: "coarse", orientation: "landscape" })).toBe(true);
    expect(isMobileViewport({ width: 1280, height: 800, pointer: "fine" })).toBe(false);
    expect(isMobileLandscapeViewport({ width: 1280, height: 800, pointer: "fine" })).toBe(false);
    expect(isMobileViewport({ width: 844, height: 390, pointer: "fine" })).toBe(false);
    expect(MOBILE_SHELL_MEDIA_QUERY).toContain("max-width: 767px");
    expect(MOBILE_SHELL_MEDIA_QUERY).toContain("max-height: 500px");
    expect(MOBILE_SHELL_MEDIA_QUERY).toContain("pointer: coarse");
    expect(MOBILE_LANDSCAPE_MEDIA_QUERY).toContain("orientation: landscape");
  });

  it("routes iOS gain through MediaStreamDestination and falls back when that API is missing", () => {
    const destination = { id: "destination" };
    const stream = { id: "stream" };
    const mediaDest = { stream, disconnect() {} };
    const ctx = {
      destination,
      createMediaStreamDestination: () => mediaDest,
    };
    const gain = fakeGain();
    const audio = fakeAudio();
    expect(canCreateMediaStreamDestination(ctx as unknown as AudioContext)).toBe(true);
    const route = connectGainThroughHtmlAudio({
      ctx: ctx as unknown as AudioContext,
      gain: gain as unknown as GainNode,
      audioEl: audio as unknown as HTMLAudioElement,
      preferHtmlAudio: true,
    });
    expect(route.usedHtmlAudio).toBe(true);
    expect(gain.connected).toEqual([mediaDest]);
    expect(audio.srcObject).toBe(stream);
    expect(audio.paused).toBe(false);
    route.cleanup();
    expect(audio.paused).toBe(true);
    expect(audio.srcObject).toBeNull();
    expect(audio.removed).toBe(true);

    const fallbackGain = fakeGain();
    const fallbackCtx = { destination };
    expect(canCreateMediaStreamDestination(fallbackCtx as unknown as AudioContext)).toBe(false);
    const fallback = connectGainThroughHtmlAudio({
      ctx: fallbackCtx as unknown as AudioContext,
      gain: fallbackGain as unknown as GainNode,
      audioEl: fakeAudio() as unknown as HTMLAudioElement,
      preferHtmlAudio: true,
    });
    expect(fallback.usedHtmlAudio).toBe(false);
    expect(fallbackGain.connected).toEqual([destination]);
  });

  it("renders StageLoader stages, percentage, and active/completed pills", () => {
    expect(stageFromPercent(10, 4)).toBe(1);
    expect(stageFromPercent(46, 4)).toBe(2);
    expect(stageFromPercent(100, 4)).toBe(4);
    const html = renderToStaticMarkup(
      createElement(StageLoader, {
        active: true,
        stages: DESKTOP_STAGES,
        stage: 2,
        percent: 46,
      }),
    );
    expect(html).toContain("Stage 2/4: Opening tunnel");
    expect(html).toContain("46%");
    expect(html).toContain("ssh-step-done");
    expect(html).toContain("ssh-step-active");
    expect(html).toContain("1. Starting streamer");
    expect(html).toContain("2. Opening tunnel");
    expect(html).toContain("4. Stream live");
    expect(renderToStaticMarkup(createElement(StageLoader, { active: false, stages: DESKTOP_STAGES }))).toBe("");
  });

  it("wires landscape theater, iOS audio unlock, mobile Controls cleanup, and connecting StageLoader", async () => {
    const hook = await readFile(path.join(root, "client/src/components/useMobileShell.ts"), "utf8");
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const hub = await readFile(path.join(root, "client/src/components/mobile/MobileHubScreen.tsx"), "utf8");
    const desktopTab = await readFile(path.join(root, "client/src/components/mobile/MobileDesktopTab.tsx"), "utf8");
    const audio = await readFile(path.join(root, "client/src/desktopAudio.ts"), "utf8");
    const webrtcAudio = await readFile(path.join(root, "client/src/webrtcAudio.ts"), "utf8");
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    const files = await readFile(path.join(root, "client/src/pages/FilesPage.tsx"), "utf8");
    const processes = await readFile(path.join(root, "client/src/pages/ProcessesPage.tsx"), "utf8");
    const fixes = await readFile(path.join(root, "client/src/components/mobile/MobileFixesTab.tsx"), "utf8");
    const archives = await readFile(path.join(root, "client/src/pages/ArchivesPage.tsx"), "utf8");
    const terminal = await readFile(path.join(root, "client/src/components/TerminalPane.tsx"), "utf8");

    expect(hook).toContain("useIsMobile");
    expect(hook).toContain("useIsMobileLandscape");
    expect(hook).toContain("MOBILE_SHELL_MEDIA_QUERY");
    expect(hook).toContain("orientationchange");
    expect(css).toContain("(max-width: 767px), ((max-height: 500px) and (pointer: coarse))");
    expect(css).toContain("(max-height: 500px) and (orientation: landscape) and (pointer: coarse)");
    expect(css).toContain("mobile-landscape-theater");
    expect(css).toContain("mobile-landscape-pill");
    expect(css).toContain("padding-inline: 0.25rem");
    expect(css).toContain("clamp(0.72rem, 3.2vw, 0.85rem)");
    expect(css).toContain("grid-template-columns: repeat(4, minmax(0, 1fr))");
    expect(css).toContain("mobile-rd-icon-bar");
    expect(css).toContain("text-overflow: clip");
    expect(hub).toContain("mobile-landscape-theater");
    expect(hub).toContain("useIsMobileLandscape");
    expect(desktopTab).toContain("landscapeTheater");
    expect(page).toContain("landscapeTheater");
    expect(page).toContain("Show UI");
    expect(page).toContain("DESKTOP_STAGES");
    expect(page).toContain("desktop-stage-loader");
    expect(page).toContain("StageLoader");

    const sheetStart = page.indexOf('font-semibold">Controls');
    const sheet = page.slice(sheetStart, page.indexOf("Close", sheetStart));
    expect(sheet).not.toContain("Audio Mixer");
    expect(page).toContain("mobile-audio-pill");

    expect(audio).toContain("playsinline");
    expect(audio).toContain("unlockIosPlaybackElement");
    expect(audio).toContain("releaseIosPlaybackElement");
    expect(audio).toContain("SILENT_WAV_DATA_URI");
    expect(webrtcAudio).toContain("createMediaStreamDestination");
    expect(webrtcAudio).toContain("connectGainThroughHtmlAudio");
    expect(session).toContain("connectGainThroughHtmlAudio");
    expect(session).toContain("htmlAudioRoute?.cleanup()");
    expect(files).toContain("FILES_STAGES");
    expect(processes).toContain("PROCESSES_STAGES");
    expect(fixes).toContain("FIXES_STAGES");
    expect(archives).toContain("SCREENSHOT_STAGES");
    expect(terminal).toContain("StageLoader");
    expect(terminal).toContain("CONSOLE_STAGES");
  });
});
