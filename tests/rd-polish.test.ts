import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createWheelScaler,
  isMacCtrlShortcut,
  isMacViewer,
  mapViewerKeyEvent,
  primaryMonitorId,
  shouldShowUnmutePrompt,
} from "../client/src/desktopInput.js";
import { pcmFillMs, pcmPlaybackRate, pcmShouldPlay, PCM_WORKLET_MAX_MS, PCM_WORKLET_TARGET_MS } from "../client/src/webrtcAudio.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("Remote Desktop polish helpers", () => {
  it("scales Mac trackpad pixel deltas and keeps line-mode wheel clicks crisp", () => {
    const scaler = createWheelScaler();
    expect(scaler.consume(0, 0)).toBe(0);
    expect(scaler.consume(8, 0)).toBe(-20);
    expect(Math.abs(scaler.consume(80, 0))).toBeLessThanOrEqual(480);
    expect(scaler.consume(1, 1)).toBe(-120);
    expect(scaler.consume(-1, 1)).toBe(120);
    const burst = createWheelScaler();
    let total = 0;
    for (let i = 0; i < 60; i += 1) total += burst.consume(4, 0);
    expect(Math.abs(total)).toBeLessThan(60 * 120);
    expect(Math.abs(total)).toBeGreaterThan(0);
  });

  it("maps Mac Command editing shortcuts onto Control", () => {
    expect(isMacViewer({ platform: "MacIntel", userAgent: "Mozilla/5.0" })).toBe(true);
    expect(isMacViewer({ platform: "Win32", userAgent: "Windows", userAgentData: { platform: "Windows" } })).toBe(false);
    expect(isMacCtrlShortcut("v")).toBe(true);
    expect(isMacCtrlShortcut("c")).toBe(true);
    expect(mapViewerKeyEvent({ key: "v", metaKey: true, ctrlKey: false }, true)).toEqual({
      key: "v",
      remapMetaToCtrl: true,
      pasteShortcut: true,
    });
    expect(mapViewerKeyEvent({ key: "v", metaKey: false, ctrlKey: true }, false).pasteShortcut).toBe(true);
    expect(mapViewerKeyEvent({ key: "v", metaKey: true, ctrlKey: false }, false).remapMetaToCtrl).toBe(false);
  });

  it("shows Click to unmute while AudioContext is suspended or interrupted", () => {
    expect(shouldShowUnmutePrompt("suspended")).toBe(true);
    expect(shouldShowUnmutePrompt("interrupted")).toBe(true);
    expect(shouldShowUnmutePrompt("running")).toBe(false);
    expect(shouldShowUnmutePrompt("missing")).toBe(false);
    expect(primaryMonitorId([{ id: "monitor-2" }, { id: "monitor-1", primary: true }])).toBe("monitor-1");
  });

  it("widens the audio jitter buffer and nudges playback for clock drift", () => {
    expect(PCM_WORKLET_TARGET_MS).toBeGreaterThanOrEqual(90);
    expect(PCM_WORKLET_TARGET_MS).toBeLessThanOrEqual(110);
    expect(PCM_WORKLET_MAX_MS).toBeGreaterThanOrEqual(280);
    expect(PCM_WORKLET_MAX_MS).toBeLessThanOrEqual(320);
    expect(pcmFillMs(9600, 48000)).toBe(100);
    expect(pcmShouldPlay(40, false)).toBe(false);
    expect(pcmShouldPlay(50, false)).toBe(true);
    expect(pcmShouldPlay(0, true)).toBe(true);
    expect(pcmPlaybackRate(100)).toBeCloseTo(1, 5);
    expect(pcmPlaybackRate(160)).toBeGreaterThan(1);
    expect(pcmPlaybackRate(160)).toBeLessThanOrEqual(1.015);
    expect(pcmPlaybackRate(40)).toBeLessThan(1);
    expect(pcmPlaybackRate(40)).toBeGreaterThanOrEqual(0.985);
  });

  it("keeps the WebRTC session alive across modules and polishes Remote Desktop chrome", async () => {
    const app = await readFile(path.join(root, "client/src/App.tsx"), "utf8");
    const layout = await readFile(path.join(root, "client/src/components/Layout.tsx"), "utf8");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const mini = await readFile(path.join(root, "client/src/components/DesktopMiniPlayer.tsx"), "utf8");
    const fleet = await readFile(path.join(root, "client/src/pages/FleetPage.tsx"), "utf8");
    const files = await readFile(path.join(root, "client/src/pages/FilesPage.tsx"), "utf8");
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    expect(app).toContain("DesktopSessionProvider");
    expect(layout).toContain("DesktopMiniPlayer");
    expect(layout).toContain("<DesktopPage persist />");
    expect(layout).toContain("theater-exit");
    expect(layout).toContain("sidebar-edge-toggle");
    expect(page).toContain("if (!persist) void disconnect()");
    expect(page).toContain("Click to unmute audio");
    expect(page).toContain("shouldShowUnmutePrompt");
    expect(page).toContain("preserveAudio");
    expect(page).toContain("disconnect({ preserveAudio: true })");
    expect(page).toContain("mobile-audio-pill");
    const audio = await readFile(path.join(root, "client/src/desktopAudio.ts"), "utf8");
    expect(audio).toContain("audioSession");
    expect(audio).toContain('session.type = "playback"');
    expect(audio).toContain("createBuffer(1, 1, 22050)");
    expect(audio).toContain("interrupted");
    expect(session).toContain("audioContextNeedsResume");
    expect(page).toContain('type: "clipboard"');
    expect(page).not.toContain("Clear WebRTC Cache");
    expect(page).not.toContain("Clear VNC Cache");
    expect(page).not.toContain("friend PC");
    expect(mini).toContain("View-Only");
    expect(mini).toContain("Return to Desktop");
    expect(mini).toContain("ZoomViewport");
    expect(page).toContain("side-split-handle");
    expect(page).toContain("ZoomViewport");
    expect(page).toContain("30 FPS");
    expect(page).toContain("60 FPS");
    expect(page).toContain("quality, fps, lowData: relayEnabled");
    expect(page).not.toContain("sharpText");
    expect(page).not.toContain("setMonitor(item.id);\n                    setLayout(\"native\")");
    expect(page).toContain('className="relative min-w-0 flex-1 overflow-hidden rounded border border-[#2f5a28] bg-black"');
    expect(session).toContain("fps: options.fps === 60 ? 60 : 30");
    expect(mini).not.toContain("friend PC");
    expect(fleet).toContain("Clear WebRTC Cache");
    expect(fleet).toContain("Clear VNC Cache");
    expect(fleet).toContain("Selected PC Action Bar");
    expect(files).toContain("Clear WebRTC Cache");
    expect(files).toContain("Clear VNC Cache");
    expect(session).toContain("createWheelScaler");
    expect(session).toContain("mapViewerKeyEvent");
    expect(session).toContain('type: "clipboard"');
    expect(session).toContain("setLocalMuted");
  });
});
