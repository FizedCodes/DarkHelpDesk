import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nativeCanvasHidden, sideBySideLayoutVisible } from "../client/src/desktopUi.js";
import { iceStateFailed, iceStateNeedsGrace, ICE_GRACE_MS, videoStalled } from "../client/src/webrtcAudio.js";
import {
  createReconnectController,
  MAX_RECONNECT_ATTEMPTS,
  RECONNECT_BACKOFF_MS,
  reconnectBackoffMs,
} from "../client/src/webrtcReconnect.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
    pending: () => timers.size,
  };
}

describe("WebRTC reconnect controller and stall recovery", () => {
  it("debounces repeated stalls, ignores stale generations, and backs off", async () => {
    const clock = fakeClock();
    const started: number[] = [];
    let closed = 0;
    const statuses: string[] = [];
    const controller = createReconnectController({
      clock,
      closeViewer: () => {
        closed += 1;
      },
      startViewer: (generation) => {
        started.push(generation);
      },
      onStalled: () => statuses.push("Stalled"),
      onExhausted: () => statuses.push("Disconnected"),
    });
    const first = controller.begin();
    controller.requestReconnect("stall", first);
    controller.requestReconnect("stall", first);
    controller.requestReconnect("error", first);
    expect(controller.attempts()).toBe(1);
    expect(clock.pending()).toBe(1);
    expect(reconnectBackoffMs(1)).toBe(RECONNECT_BACKOFF_MS[0]);
    clock.advance(499);
    expect(started).toEqual([]);
    clock.advance(1);
    await Promise.resolve();
    expect(started).toEqual([first + 1]);
    expect(closed).toBeGreaterThan(0);

    const stale = first;
    controller.requestReconnect("stall", stale);
    expect(controller.attempts()).toBe(1);

    controller.noteLive(controller.generation());
    expect(controller.attempts()).toBe(0);
    controller.requestReconnect("stall", controller.generation());
    expect(controller.attempts()).toBe(1);
    clock.advance(RECONNECT_BACKOFF_MS[0]);
    await Promise.resolve();
    expect(started.at(-1)).toBe(controller.generation());
  });

  it("closes every viewer when retries are exhausted and cancels pending backoff", async () => {
    const clock = fakeClock();
    let closed = 0;
    let exhausted = 0;
    const controller = createReconnectController({
      clock,
      closeViewer: () => {
        closed += 1;
      },
      startViewer: () => undefined,
      onStalled: () => undefined,
      onExhausted: () => {
        exhausted += 1;
      },
    });
    const generation = controller.begin();
    for (let i = 0; i < MAX_RECONNECT_ATTEMPTS; i += 1) {
      controller.requestReconnect("stall", controller.generation());
      clock.advance(reconnectBackoffMs(i + 1));
      await Promise.resolve();
    }
    expect(controller.attempts()).toBe(MAX_RECONNECT_ATTEMPTS);
    controller.requestReconnect("stall", controller.generation());
    expect(exhausted).toBe(1);
    expect(closed).toBeGreaterThan(0);
    expect(clock.pending()).toBe(0);

    const pendingClock = fakeClock();
    const cancelled = createReconnectController({
      clock: pendingClock,
      closeViewer: () => undefined,
      startViewer: () => {
        throw new Error("retry should have been cancelled");
      },
      onStalled: () => undefined,
      onExhausted: () => undefined,
    });
    cancelled.begin();
    cancelled.requestReconnect("stall", cancelled.generation());
    cancelled.dispose();
    pendingClock.advance(4000);
    expect(pendingClock.pending()).toBe(0);
    expect(generation).toBeGreaterThan(0);
  });

  it("starts a fresh session when the old session ID is gone", async () => {
    const clock = fakeClock();
    let fresh = 0;
    const controller = createReconnectController({
      clock,
      closeViewer: () => undefined,
      startViewer: () => {
        throw new Error("dead session IDs must not be retried");
      },
      startFreshSession: () => {
        fresh += 1;
      },
      onStalled: () => undefined,
      onExhausted: () => undefined,
    });
    controller.begin();
    controller.requestReconnect("session-gone", controller.generation());
    clock.advance(RECONNECT_BACKOFF_MS[0]);
    await Promise.resolve();
    expect(fresh).toBe(1);
  });

  it("keeps Side-by-side tiles mounted while stalled or disconnected", async () => {
    expect(sideBySideLayoutVisible({ sideBySide: true, status: "Live", hasFrame: true })).toBe(true);
    expect(sideBySideLayoutVisible({ sideBySide: true, status: "Stalled", hasFrame: true })).toBe(true);
    expect(sideBySideLayoutVisible({ sideBySide: true, status: "Disconnected", hasFrame: true })).toBe(true);
    expect(sideBySideLayoutVisible({ sideBySide: true, status: "Disconnected", hasFrame: false })).toBe(false);
    expect(nativeCanvasHidden({ sideBySide: true, showPreview: false })).toBe(true);
    expect(nativeCanvasHidden({ sideBySide: false, showPreview: false })).toBe(false);

    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain("sideBySideLayoutVisible");
    expect(page).toContain("nativeCanvasHidden");
    expect(page).toContain("createReconnectController");
    expect(page).toContain("Stalled · Reconnecting...");
    expect(page).not.toContain("sideBySide && live");
    expect(page).not.toContain('opacity-0" : ""} ${frozen ? "opacity-50"');
    expect(page).not.toContain("friend PC");
  });

  it("tracks frozen video separately from ping/pong and grants ICE a grace period", async () => {
    expect(videoStalled({ now: 5_000, lastVideo: 2_000 })).toBe(true);
    expect(videoStalled({ now: 3_000, lastVideo: 2_000 })).toBe(false);
    expect(iceStateNeedsGrace("disconnected")).toBe(true);
    expect(iceStateFailed("failed")).toBe(true);
    expect(ICE_GRACE_MS).toBeGreaterThanOrEqual(2500);
    expect(ICE_GRACE_MS).toBeLessThanOrEqual(3000);

    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    expect(session).toContain("videoStalled");
    expect(session).toContain("scheduleIceGrace");
    expect(session).toContain("ICE_GRACE_MS");
    expect(session).toContain("createDesktopAudioPlayer");
    const audio = await readFile(path.join(root, "client/src/webrtcAudio.ts"), "utf8");
    expect(audio).toContain("AudioWorklet");
    expect(audio).toContain("createBufferSourcePlayer");
  });
});
