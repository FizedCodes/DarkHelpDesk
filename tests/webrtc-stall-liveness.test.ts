import { describe, expect, it } from "vitest";
import {
  DECODE_STALL_MS,
  HEARTBEAT_TIMEOUT_MS,
  decodeStallDecision,
  shouldReconnectForLiveness,
  simulateStaticTwoMonitorSession,
} from "../client/src/webrtcLiveness.js";
import {
  HEALTHY_RESET_MS,
  createReconnectController,
} from "../client/src/webrtcReconnect.js";
import { FIRST_FRAME_KEYFRAME_MS, VIEWER_TIMEOUT_MS } from "../client/src/webrtcTransport.js";

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    schedule: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    cancel: (id: number) => {
      timers.delete(id);
    },
    advance: (ms: number) => {
      now += ms;
      for (const [id, timer] of [...timers.entries()]) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.fn();
        }
      }
    },
  };
}

describe("WebRTC stall liveness and static desktop", () => {
  it("keeps a two-monitor static session live for 30s on datachannel and WS relay", () => {
    for (const transport of ["webrtc", "ws"] as const) {
      const result = simulateStaticTwoMonitorSession({ transport, durationMs: 30_000 });
      expect(result.reconnects).toBe(0);
      expect(result.live).toBe(true);
      expect(result.lastImageKept).toBe(true);
      expect(result.status).toBe("Live");
    }
  });

  it("reconnects within 6-8s after heartbeats stop", () => {
    const result = simulateStaticTwoMonitorSession({
      transport: "webrtc",
      durationMs: 12_000,
      stopHeartbeatsAtMs: 2_000,
    });
    expect(result.reconnects).toBeGreaterThan(0);
    expect(HEARTBEAT_TIMEOUT_MS).toBeGreaterThanOrEqual(6000);
    expect(HEARTBEAT_TIMEOUT_MS).toBeLessThanOrEqual(8000);
    expect(shouldReconnectForLiveness({ live: true, now: 8_000, lastBeat: 2_000 })).toBe(true);
    expect(shouldReconnectForLiveness({ live: true, now: 7_000, lastBeat: 2_000 })).toBe(false);
  });

  it("resets reconnect attempts only after 20s healthy", () => {
    const clock = fakeClock();
    const controller = createReconnectController({
      clock,
      closeViewer: () => undefined,
      startViewer: () => undefined,
      onStalled: () => undefined,
      onExhausted: () => undefined,
    });
    const generation = controller.begin();
    controller.requestReconnect("stall", generation);
    expect(controller.attempts()).toBe(1);
    clock.advance(500);
    controller.noteLive(controller.generation());
    expect(controller.attempts()).toBe(1);
    clock.advance(HEALTHY_RESET_MS - 1);
    expect(controller.attempts()).toBe(1);
    clock.advance(1);
    expect(controller.attempts()).toBe(0);
  });

  it("requests a keyframe after decode stall and reconnects only after two attempts", () => {
    expect(
      decodeStallDecision({
        now: 12_000,
        lastReceivedAt: 11_500,
        lastDecodedAt: 1_000,
        keyframeAttempts: 0,
        stallMs: DECODE_STALL_MS,
      }),
    ).toEqual({ requestKeyframe: true, reconnect: false });
    expect(
      decodeStallDecision({
        now: 12_000,
        lastReceivedAt: 11_500,
        lastDecodedAt: 1_000,
        keyframeAttempts: 2,
        stallMs: DECODE_STALL_MS,
      }),
    ).toEqual({ requestKeyframe: false, reconnect: true });
    expect(FIRST_FRAME_KEYFRAME_MS).toBe(4000);
    expect(VIEWER_TIMEOUT_MS).toBe(12000);
  });
});
