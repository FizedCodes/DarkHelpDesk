import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MINI_PLAYER_CONTROLS_START_OPEN,
  MINI_PLAYER_DEFAULT_ASPECT,
  MINI_PLAYER_DEFAULT_WIDTH,
  MINI_PLAYER_MIN_WIDTH,
  miniPlayerAspectRatio,
  miniPlayerResizeSize,
  miniPlayerSizeForAspect,
  toggleMiniPlayerControls,
} from "../client/src/components/DesktopMiniPlayer.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("Remote Desktop mini-player", () => {
  it("starts with the Liquid Glass control bar collapsed and toggles it open then closed", () => {
    expect(MINI_PLAYER_CONTROLS_START_OPEN).toBe(false);
    const opened = toggleMiniPlayerControls(MINI_PLAYER_CONTROLS_START_OPEN);
    expect(opened).toBe(true);
    expect(toggleMiniPlayerControls(opened)).toBe(false);
  });

  it("sizes the floating card to 16:9 by default and to the live canvas aspect ratio", () => {
    expect(miniPlayerAspectRatio(0, 0)).toBe(MINI_PLAYER_DEFAULT_ASPECT);
    expect(miniPlayerAspectRatio(1920, 1080)).toBeCloseTo(16 / 9, 5);
    expect(miniPlayerAspectRatio(1280, 1024)).toBeCloseTo(5 / 4, 5);

    const fallback = miniPlayerSizeForAspect(MINI_PLAYER_DEFAULT_WIDTH, MINI_PLAYER_DEFAULT_ASPECT);
    expect(fallback).toEqual({ w: 420, h: 236 });
    expect(fallback.w / fallback.h).toBeCloseTo(16 / 9, 2);

    const matched = miniPlayerSizeForAspect(400, miniPlayerAspectRatio(1280, 1024));
    expect(matched.w).toBe(400);
    expect(matched.h).toBe(320);
    expect(matched.w / matched.h).toBeCloseTo(5 / 4, 5);
  });

  it("keeps aspect ratio while resizing so the video stays edge-to-edge", () => {
    const wider = miniPlayerResizeSize(420, 80, 10, 16 / 9);
    expect(wider.w).toBe(500);
    expect(wider.h).toBe(Math.round(500 / (16 / 9)));
    expect(wider.w / wider.h).toBeCloseTo(16 / 9, 2);

    const taller = miniPlayerResizeSize(420, 8, 45, 16 / 9);
    expect(taller.h).toBeGreaterThan(236);
    expect(taller.w / taller.h).toBeCloseTo(16 / 9, 2);

    const clamped = miniPlayerSizeForAspect(120, 16 / 9);
    expect(clamped.w).toBe(MINI_PLAYER_MIN_WIDTH);
    expect(clamped.h).toBe(Math.round(MINI_PLAYER_MIN_WIDTH / (16 / 9)));
  });

  it("overlays Liquid Glass controls on edge-to-edge video with no reserved black bar", async () => {
    const mini = await readFile(path.join(root, "client/src/components/DesktopMiniPlayer.tsx"), "utf8");
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");

    expect(mini).toContain("MINI_PLAYER_CONTROLS_START_OPEN");
    expect(mini).toContain("useState(MINI_PLAYER_CONTROLS_START_OPEN)");
    expect(mini).toContain("toggleMiniPlayerControls");
    expect(mini).toContain('aria-expanded={controlsOpen}');
    expect(mini).toContain('controlsOpen ? "⌃" : "⌄"');
    expect(mini).toContain("View-Only");
    expect(mini).toContain("Audio Mixer");
    expect(mini).toContain("Return to Desktop");
    expect(mini).toContain("Disconnect");
    expect(mini).toContain("ZoomViewport");
    expect(mini).toContain('data-view-only="true"');
    expect(mini).not.toContain("friend PC");
    expect(mini).not.toContain("mini-player-bar-visible");

    expect(css).toContain("object-fit: cover");
    expect(css).toContain("backdrop-filter: blur(20px) saturate(180%)");
    expect(css).toContain("-webkit-backdrop-filter: blur(20px) saturate(180%)");
    expect(css).toContain("linear-gradient(180deg, rgba(255, 255, 255, 0.22) 0%, rgba(255, 255, 255, 0.08) 100%)");
    expect(css).toContain("1px solid rgba(255, 255, 255, 0.28)");
    expect(css).toContain("inset 0 1px 0 rgba(255, 255, 255, 0.45)");
    expect(css).toContain(".mini-player-bar-open");
    expect(css).toContain("position: absolute");
    expect(css).not.toContain(".mini-player:hover .mini-player-bar");
  });
});
