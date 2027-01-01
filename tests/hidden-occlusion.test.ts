import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { shouldReconnectForLiveness } from "../client/src/webrtcLiveness.js";
import {
  HIDDEN_RESUME_LIVE_MS,
  dropAudioBacklog,
  hiddenClientShouldDropAudio,
  hiddenClientShouldDropVideo,
  jsWasFrozen,
  protocolPingShouldClose,
  shouldDropUntilLiveKeyframe,
  shouldTreatBackgroundAsFatal,
  simulateBackgroundPeriod,
  viewerIsBackgrounded,
  visibilityResumeAction,
} from "../client/src/visibilitySession.js";
import {
  decideAudioRoute,
  decideHiddenVideoDrop,
} from "../server/src/remote/webrtc-backpressure.js";
import { protocolPingShouldClose as serverPingShouldClose } from "../server/src/remote/webrtc-bridge.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("hidden tab, occlusion, and live resume", () => {
  it("treats hidden and freeze as backgrounded, and ignores blur while visible", () => {
    expect(viewerIsBackgrounded({ visibilityState: "hidden", hiddenTabEnabled: true })).toBe(true);
    expect(viewerIsBackgrounded({
      visibilityState: "visible",
      documentHasFocus: false,
      hiddenTabEnabled: true,
    })).toBe(false);
    expect(viewerIsBackgrounded({
      visibilityState: "visible",
      frozen: true,
      hiddenTabEnabled: true,
    })).toBe(true);
    expect(viewerIsBackgrounded({
      visibilityState: "visible",
      documentHasFocus: true,
      hiddenTabEnabled: true,
    })).toBe(false);
    expect(viewerIsBackgrounded({
      visibilityState: "visible",
      documentHasFocus: false,
      hiddenTabEnabled: false,
    })).toBe(false);
  });

  it.each([1_000, 30_000, 600_000])("keeps a live session through %d ms hidden and jumps back live", (durationMs) => {
    const result = simulateBackgroundPeriod({ durationMs, mode: "hidden" });
    expect(result.disconnected).toBe(false);
    expect(result.reconnects).toBe(0);
    expect(result.live).toBe(true);
    expect(result.droppedVideoBacklog).toBe(true);
    expect(result.droppedAudioBacklog).toBe(false);
    expect(result.requestedKeyframe).toBe(true);
    expect(result.replayedBacklog).toBe(false);
    expect(result.catchingUp).toBe(false);
    expect(result.liveWithinMs).toBeLessThanOrEqual(HIDDEN_RESUME_LIVE_MS);
    expect(shouldReconnectForLiveness({
      live: true,
      now: durationMs + 1_000,
      lastBeat: 1_000,
      hidden: true,
      hiddenTabEnabled: true,
    })).toBe(false);
  });

  it("keeps playing through blur while the viewer stays visible", () => {
    const result = simulateBackgroundPeriod({ durationMs: 8_000, mode: "blur" });
    expect(result.disconnected).toBe(false);
    expect(result.live).toBe(true);
    expect(result.droppedVideoBacklog).toBe(false);
    expect(result.droppedAudioBacklog).toBe(false);
    expect(result.requestedKeyframe).toBe(false);
    expect(result.replayedBacklog).toBe(false);
    expect(shouldTreatBackgroundAsFatal({ backgrounded: true, hiddenTabEnabled: true })).toBe(false);
    expect(visibilityResumeAction({ wasHidden: true, visible: true })).toEqual({
      resync: true,
      dropBacklog: true,
      dropAudio: false,
      requestKeyframe: true,
    });
  });

  it("drops stale audio and waits for a keyframe instead of replaying the backlog", () => {
    expect(dropAudioBacklog([1, 2, 3, 4])).toEqual([]);
    expect(shouldDropUntilLiveKeyframe({ awaitingLiveKeyframe: true, keyframe: false })).toBe(true);
    expect(shouldDropUntilLiveKeyframe({ awaitingLiveKeyframe: true, keyframe: true })).toBe(false);
    expect(jsWasFrozen({ now: 5_000, lastActivityAt: 1_000 })).toBe(true);
    expect(shouldReconnectForLiveness({
      live: true,
      now: 20_000,
      lastBeat: 1_000,
      hidden: false,
      hiddenTabEnabled: true,
      resumeGraceUntil: 22_000,
    })).toBe(false);
  });

  it("keeps the server protocol ping from closing a throttled client", () => {
    expect(protocolPingShouldClose({ hiddenTab: true, socketOpen: true, missedPong: true })).toBe(false);
    expect(serverPingShouldClose({ hiddenTab: true, socketOpen: true, missedPong: true })).toBe(false);
    expect(protocolPingShouldClose({ hiddenTab: false, socketOpen: true, missedPong: true })).toBe(true);
    expect(hiddenClientShouldDropVideo({ hiddenTab: true, viewerHidden: true })).toBe(true);
    expect(hiddenClientShouldDropAudio({ hiddenTab: true, viewerHidden: true })).toBe(false);
    expect(decideHiddenVideoDrop({ hiddenTab: true, viewerHidden: true, kindIsVideo: true })).toBe(true);
    expect(decideAudioRoute({
      audioWsOpen: true,
      audioBufferedAmount: 0,
      viewerHidden: true,
      hiddenTab: true,
    }).drop).toBe(false);
  });

  it("wires occlusion listeners, backlog drop, and silent reconnect in the viewer", async () => {
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const bridge = await readFile(path.join(root, "server/src/remote/webrtc-bridge.ts"), "utf8");
    expect(session).toContain("window.addEventListener(\"blur\", onBlur)");
    expect(session).toContain("flushAudioBacklog");
    expect(session).toContain("awaitingLiveKeyframe");
    expect(session).toContain("viewer-state");
    expect(session).toContain("RESUME_LIVENESS_GRACE_MS");
    expect(page).toContain("viewerIsBackgrounded");
    expect(page).toContain("requestReconnect(\"error\"");
    expect(bridge).toContain("protocolPingShouldClose");
    expect(bridge).toContain("viewer-state");
    expect(bridge).toContain("decideHiddenVideoDrop");
  });
});
