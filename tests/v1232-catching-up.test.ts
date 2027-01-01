import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import { decodeCatchingUp } from "../client/src/webrtcLiveness.js";
import {
  catchingUpCeilingDecision,
  shouldClearCatchingUp,
  shouldCountReceivedFrame,
  shouldSuppressLagResync,
  simulateGraceLag,
  simulatePreKeyGap,
  simulateResumeBurst,
} from "../client/src/visibilitySession.js";

describe("v1.23.2 catching-up resume loop", () => {
  it("coalesces hidden, visible, and unpause into one resync", () => {
    const burst = simulateResumeBurst([
      { type: "pause", at: 1_000 },
      { type: "visible", at: 1_040 },
      { type: "focus", at: 1_080 },
      { type: "unpause", at: 1_120 },
    ]);
    expect(burst.resyncs).toBe(1);
    expect(burst.epoch).toBe(1);
  });

  it("does not treat blur or focus as a resume", () => {
    const burst = simulateResumeBurst([
      { type: "blur", at: 1_000 },
      { type: "focus", at: 1_080 },
    ]);
    expect(burst.resyncs).toBe(0);
  });

  it("does not grow the rx/dec gap for deltas dropped while waiting for a keyframe", () => {
    expect(
      shouldCountReceivedFrame({
        hiddenTabEnabled: true,
        waitingForKeyframe: true,
        configuring: false,
        awaitingLiveKeyframe: false,
        keyframe: false,
      }),
    ).toBe(false);
    const gap = simulatePreKeyGap({ hiddenTabEnabled: true, deltas: 40, waitingForKeyframe: true });
    expect(gap.received).toBe(0);
    expect(gap.droppedPreKey).toBe(40);
    expect(gap.gap).toBe(0);
    const legacy = simulatePreKeyGap({ hiddenTabEnabled: false, deltas: 40, waitingForKeyframe: true });
    expect(legacy.gap).toBe(40);
  });

  it("does not enter catching up for a lag spike during resume grace", () => {
    expect(
      shouldSuppressLagResync({
        hiddenTabEnabled: true,
        now: 2_000,
        resumeGraceUntil: 4_500,
        awaitingLiveKeyframe: false,
        waitingForKeyframe: false,
      }),
    ).toBe(true);
    expect(simulateGraceLag({ hiddenTabEnabled: true, now: 2_000, resumeGraceUntil: 4_500, gap: 40 })).toEqual({
      catchingUp: false,
      resync: false,
    });
    expect(simulateGraceLag({ hiddenTabEnabled: false, now: 2_000, resumeGraceUntil: 4_500, gap: 40 }).catchingUp).toBe(true);
  });

  it("clears catching up after a live keyframe when the queue is below threshold", () => {
    expect(
      shouldClearCatchingUp({
        hiddenTabEnabled: true,
        liveKeyframeDecoded: true,
        decodeQueueSize: 1,
        threshold: 5,
        gap: 2,
      }),
    ).toBe(true);
    expect(decodeCatchingUp({ received: 12, decoded: 10, decodeQueueSize: 1, catchingUp: true, fps: 30 })).toBe(false);
    expect(
      catchingUpCeilingDecision({
        hiddenTabEnabled: true,
        catchingUp: true,
        now: 8_000,
        catchingUpSince: 2_000,
        lastForcedAt: 0,
      }).force,
    ).toBe(true);
    expect(
      catchingUpCeilingDecision({
        hiddenTabEnabled: true,
        catchingUp: true,
        now: 9_000,
        catchingUpSince: 2_000,
        lastForcedAt: 8_000,
      }).force,
    ).toBe(false);
    expect(APP_VERSION).toBe("1.24.33");
  });
});
