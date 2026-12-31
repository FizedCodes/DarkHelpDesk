import { describe, expect, it } from "vitest";
import { AdaptiveJitterBuffer, concealGap } from "../client/src/audioJitter.js";
import { shouldReconnectForLiveness } from "../client/src/webrtcLiveness.js";
import {
  MAX_RECONNECT_ATTEMPTS,
  createReconnectController,
  reconnectBackoffMs,
} from "../client/src/webrtcReconnect.js";
import {
  dropHiddenBacklog,
  shouldPauseDecode,
  visibilityResumeAction,
} from "../client/src/visibilitySession.js";
import { formatLiveStats, formatMonitorTileLabel } from "../client/src/desktopUi.js";
import { DEFAULT_FEATURE_FLAGS, readFeatureFlagsFromSearch } from "../client/src/featureFlags.js";
import { streamerFlagArgs, readFeatureFlags } from "../server/src/remote/feature-flags.js";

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

describe("v1.23 audio jitter, visibility, reconnect, and flags", () => {
  it("primes an adaptive jitter buffer and conceals underruns with a fade", () => {
    const buffer = new AdaptiveJitterBuffer(48000, 200);
    const packet = new Float32Array(960 * 2);
    packet[0] = 0.5;
    packet[1] = -0.5;
    buffer.push(packet, 1000);
    expect(buffer.primed).toBe(false);
    const silent = buffer.pullFrame();
    expect(silent.left).toBe(0);
    for (let i = 0; i < 4; i += 1) buffer.push(packet, 1020 + i * 20);
    let heard = false;
    for (let i = 0; i < 960 * 5; i += 1) {
      const frame = buffer.pullFrame();
      if (frame.left !== 0) heard = true;
    }
    expect(heard).toBe(true);
    const concealed = buffer.pullFrame();
    expect(concealed.concealed).toBe(true);
    expect(buffer.counters().underruns).toBeGreaterThan(0);
    expect(buffer.counters().concealedGaps).toBeGreaterThan(0);
    expect(Math.abs(concealed.left)).toBeLessThan(0.5);
    const fade = concealGap(1, -1, 0, 0, 4);
    expect(fade[0]).toBeGreaterThan(0);
    expect(fade[0]).toBeLessThan(1);
  });

  it("pauses decode while hidden and resyncs on visibility without dropping the transport contract", () => {
    expect(shouldPauseDecode(true, true)).toBe(true);
    expect(shouldPauseDecode(true, false)).toBe(false);
    expect(shouldReconnectForLiveness({ live: true, now: 20_000, lastBeat: 1_000, hidden: true, hiddenTabEnabled: true })).toBe(false);
    expect(shouldReconnectForLiveness({ live: true, now: 20_000, lastBeat: 1_000, hidden: true, hiddenTabEnabled: false })).toBe(true);
    expect(visibilityResumeAction({ wasHidden: true, visible: true })).toEqual({
      resync: true,
      dropBacklog: true,
      dropAudio: false,
      requestKeyframe: true,
    });
    expect(dropHiddenBacklog([1, 2, 3, 4], 2)).toEqual([3, 4]);
  });

  it("reconnects with backoff and can continue past the old five-attempt cap", async () => {
    expect(reconnectBackoffMs(1)).toBe(500);
    expect(reconnectBackoffMs(2)).toBe(1000);
    expect(reconnectBackoffMs(5)).toBe(8000);
    const clock = fakeClock();
    let starts = 0;
    const controller = createReconnectController({
      clock,
      unlimited: true,
      closeViewer: () => undefined,
      startViewer: () => {
        starts += 1;
      },
      onStalled: () => undefined,
      onExhausted: () => {
        throw new Error("unlimited reconnect must not exhaust");
      },
    });
    const generation = controller.begin();
    for (let i = 0; i < MAX_RECONNECT_ATTEMPTS + 2; i += 1) {
      controller.requestReconnect("stall", controller.generation());
      clock.advance(10_000);
      await Promise.resolve();
    }
    expect(controller.attempts()).toBeGreaterThan(MAX_RECONNECT_ATTEMPTS);
    expect(starts).toBeGreaterThan(MAX_RECONNECT_ATTEMPTS);
    expect(generation).toBeGreaterThan(0);
  });

  it("defaults feature flags on and restores the v1.22 stats pill when viewer layout is off", () => {
    expect(DEFAULT_FEATURE_FLAGS.audioJitter).toBe(true);
    expect(readFeatureFlagsFromSearch("?gpu-convert=0").gpuConvert).toBe(false);
    expect(readFeatureFlags({ DHD_AUDIO_LIMITER: "0" }).audioLimiter).toBe(false);
    expect(streamerFlagArgs({ ...DEFAULT_FEATURE_FLAGS, gpuConvert: false })).toContain("--gpu-convert=false");
    expect(formatLiveStats(58, 4.2, "H.264", {
      fpsByMonitor: { 0: 58, 1: 12 },
      viewerLayout: true,
      slowBy: "none",
      received: 10,
      decoded: 10,
    })).not.toContain("m0");
    expect(formatMonitorTileLabel({
      index: 1,
      fps: 60,
      cap: 60,
      active: true,
      bitrateKbps: 2400,
      encoder: "QSV",
      convertPath: "GPU",
    })).toContain("QSV");
  });
});
