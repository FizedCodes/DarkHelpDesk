import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import { DEFAULT_FEATURE_FLAGS, readFeatureFlagsFromSearch } from "../client/src/featureFlags.js";
import { pipFallbackUsesCanvas, pipVideoSupport } from "../client/src/pipVideo.js";
import {
  blurKeepsViewerLive,
  coalesceViewerResume,
  emptyResumeCoalesce,
  noteResumeBackground,
  shouldPauseAudio,
  shouldPauseDecode,
  simulateResumeBurst,
  viewerIsBackgrounded,
  visibilityResumeAction,
} from "../client/src/visibilitySession.js";
import { decideAudioRoute } from "../server/src/remote/webrtc-backpressure.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("v1.24.7 background playback", () => {
  it("does not pause or request a keyframe on blur or focus while visible", async () => {
    const visibleBlur = {
      visibilityState: "visible",
      documentHasFocus: false,
      hiddenTabEnabled: true,
    };
    expect(viewerIsBackgrounded(visibleBlur)).toBe(false);
    expect(blurKeepsViewerLive(visibleBlur)).toBe(true);
    expect(shouldPauseDecode(viewerIsBackgrounded(visibleBlur), true)).toBe(false);
    const burst = simulateResumeBurst([
      { type: "blur", at: 1_000 },
      { type: "focus", at: 1_200 },
      { type: "blur", at: 1_400 },
    ]);
    expect(burst.resyncs).toBe(0);
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(session).not.toContain("documentHasFocus");
    expect(page).not.toContain("documentHasFocus");
    expect(page).not.toContain("window.addEventListener(\"blur\", syncPause)");
    expect(session).toContain("Focus returning to a still-visible viewer must not resume");
  });

  it("resumes a hidden tab with exactly one keyframe", () => {
    let state = emptyResumeCoalesce();
    state = noteResumeBackground(state);
    const first = coalesceViewerResume(state, 2_000);
    const second = coalesceViewerResume(noteResumeBackground(first.state), 2_100);
    expect(first.resume).toBe(true);
    expect(second.resume).toBe(false);
    expect(visibilityResumeAction({ wasHidden: true, visible: true })).toEqual({
      resync: true,
      dropBacklog: true,
      dropAudio: false,
      requestKeyframe: true,
    });
  });

  it("keeps audio playing while the tab is hidden", () => {
    expect(shouldPauseAudio({ hidden: true, hiddenTabEnabled: true })).toBe(false);
    expect(shouldPauseDecode(true, true)).toBe(true);
    expect(decideAudioRoute({
      audioWsOpen: true,
      audioBufferedAmount: 0,
      viewerHidden: true,
      hiddenTab: true,
    }).drop).toBe(false);
  });

  it("falls back to the canvas path when PiP video is unsupported or switched off", () => {
    expect(DEFAULT_FEATURE_FLAGS.pipVideo).toBe(true);
    expect(readFeatureFlagsFromSearch("?pip-video=0").pipVideo).toBe(false);
    const unsupported = pipVideoSupport({
      pipVideoEnabled: true,
      hasTrackGenerator: false,
      hasVideoTrackGenerator: false,
    });
    expect(unsupported.supported).toBe(false);
    expect(pipFallbackUsesCanvas(unsupported)).toBe(true);
    const killed = pipVideoSupport({
      pipVideoEnabled: false,
      hasTrackGenerator: true,
      hasVideoTrackGenerator: true,
    });
    expect(killed.supported).toBe(false);
    expect(pipFallbackUsesCanvas(killed)).toBe(true);
  });

  it("bumps the app and streamer to 1.24.7 and uses worker heartbeats", async () => {
    expect(APP_VERSION).toBe("1.24.10");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(version).toContain('Number = "1.24.10"');
    expect(session).toContain("startViewerHeartbeat");
    expect(session).toContain("channel.send(text)");
    expect(page).toContain("Pop-out (PiP)");
    expect(page).not.toContain("friend PC");
  });
});
