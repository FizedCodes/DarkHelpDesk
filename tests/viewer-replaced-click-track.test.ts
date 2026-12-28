import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  classifyWebrtcJson,
  createClickToTrack,
  readClickToTrack,
  writeClickToTrack,
} from "../client/src/desktopUi.js";
import {
  createReconnectController,
  isViewerReplaced,
  RECONNECT_BACKOFF_MS,
  VIEWER_REPLACED_CODE,
  VIEWER_REPLACED_MESSAGE,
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

describe("viewer replaced halt and click-to-track", () => {
  it("treats close code 4009 and { type: replaced } as a permanent takeover", () => {
    expect(VIEWER_REPLACED_CODE).toBe(4009);
    expect(isViewerReplaced({ code: 4009 })).toBe(true);
    expect(isViewerReplaced({ type: "replaced" })).toBe(true);
    expect(isViewerReplaced({ code: 1006 })).toBe(false);
    expect(isViewerReplaced({ type: "error" })).toBe(false);
    expect(classifyWebrtcJson({ type: "replaced" })).toBe("replaced");
  });

  it("halts auto-reconnect after replaced/4009 and still reconnects unexpected drops", async () => {
    const clock = fakeClock();
    const started: number[] = [];
    const controller = createReconnectController({
      clock,
      closeViewer: () => undefined,
      startViewer: (generation) => {
        started.push(generation);
      },
      onStalled: () => undefined,
      onExhausted: () => undefined,
    });
    const first = controller.begin();
    controller.noteLive(first);
    controller.requestReconnect("stall", first);
    expect(clock.pending()).toBe(1);
    controller.markReplaced();
    expect(clock.pending()).toBe(0);
    clock.advance(RECONNECT_BACKOFF_MS[0]);
    await Promise.resolve();
    expect(started).toEqual([]);
    controller.requestReconnect("disconnect", first);
    controller.requestReconnect("error", first);
    clock.advance(4000);
    await Promise.resolve();
    expect(started).toEqual([]);

    const dropClock = fakeClock();
    const drops: number[] = [];
    const dropController = createReconnectController({
      clock: dropClock,
      closeViewer: () => undefined,
      startViewer: (generation) => {
        drops.push(generation);
      },
      onStalled: () => undefined,
      onExhausted: () => undefined,
    });
    const live = dropController.begin();
    dropController.noteLive(live);
    dropController.requestReconnect("disconnect", live);
    dropClock.advance(RECONNECT_BACKOFF_MS[0]);
    await Promise.resolve();
    expect(drops).toEqual([live + 1]);
  });

  it("ignores hover until a canvas click when click-to-track is on, then releases on outside click, blur, or view-only", () => {
    const track = createClickToTrack(true);
    track.setViewOnly(false);
    expect(track.shouldSendMove()).toBe(false);
    expect(track.cue()).toBe("Click screen to track");
    track.onCanvasDown();
    expect(track.engaged()).toBe(true);
    expect(track.shouldSendMove()).toBe(true);
    expect(track.cue()).toBe("Tracking mouse");
    track.onOutside();
    expect(track.shouldSendMove()).toBe(false);
    track.onCanvasDown();
    track.onBlur();
    expect(track.shouldSendMove()).toBe(false);
    track.onCanvasDown();
    track.setViewOnly(true);
    expect(track.shouldSendMove()).toBe(false);
    track.setViewOnly(false);
    expect(track.shouldSendMove()).toBe(false);
    track.onCanvasDown();
    track.onDisconnect();
    expect(track.shouldSendMove()).toBe(false);
  });

  it("tracks hover immediately when click-to-track is off and defaults the persisted toggle to on", () => {
    const track = createClickToTrack(false);
    track.setViewOnly(false);
    expect(track.shouldSendMove()).toBe(true);
    expect(track.cue()).toBe("Live hover tracking");
    track.setEnabled(true);
    expect(track.shouldSendMove()).toBe(false);

    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };
    expect(readClickToTrack(storage)).toBe(true);
    writeClickToTrack(false, storage);
    expect(readClickToTrack(storage)).toBe(false);
    writeClickToTrack(true, storage);
    expect(readClickToTrack(storage)).toBe(true);
  });

  it("wires replaced halt, 4009, and Click to track into the viewer UI", async () => {
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    const reconnect = await readFile(path.join(root, "client/src/webrtcReconnect.ts"), "utf8");
    const bridge = await readFile(path.join(root, "server/src/remote/webrtc-bridge.ts"), "utf8");
    expect(page).toContain("Click to track");
    expect(page).toContain("readClickToTrack");
    expect(page).toContain("markReplaced");
    expect(page).toContain("VIEWER_REPLACED_MESSAGE");
    expect(page).toContain("disabled={!selected || connecting}");
    expect(page).not.toContain("friend PC");
    expect(session).toContain("onReplaced");
    expect(session).toContain("VIEWER_REPLACED_CODE");
    expect(session).toContain("createClickToTrack");
    expect(session).toContain("shouldSendMove");
    expect(session).not.toContain('key === "Escape"');
    expect(reconnect).toContain("markReplaced");
    expect(bridge).toContain("4009");
    expect(bridge).toContain('type: "replaced"');
  });
});
