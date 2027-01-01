import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { formatLiveStats, liveViewerStatusLabel, viewerProblemPills } from "../client/src/desktopUi.js";
import {
  DECODE_LAG_HOLD_MS,
  KEYFRAME_DEBOUNCE_MS,
  decodeCatchingUp,
  decodeLagDecision,
  decodeLagFrameThreshold,
  decodeStallDecision,
  estimateDecodeLagMs,
  rebaselineDecodeCounters,
  shouldResyncOnVisible,
  shouldSkipVideoDraw,
  statsSnapshot,
} from "../client/src/webrtcLiveness.js";
import {
  DurableServerLog,
  enableUnbufferedStdio,
  installServerLogging,
  serverLogPath,
} from "../server/src/logs/serverLog.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("RD lag resync, visibility, stats, liveness, logs, and bezels", () => {
  const loggingStops: Array<() => void> = [];

  afterEach(() => {
    while (loggingStops.length > 0) loggingStops.pop()?.();
  });

  it("resyncs when the rx/dec gap or decode queue stays high for about a second", () => {
    expect(decodeLagFrameThreshold(1)).toBe(5);
    expect(decodeLagFrameThreshold(30)).toBe(10);
    expect(estimateDecodeLagMs({ gap: 99, fps: 1 })).toBe(99_000);
    const first = decodeLagDecision({
      now: 1_000,
      received: 212_413,
      decoded: 212_314,
      decodeQueueSize: 12,
      fps: 1,
      lagSince: 0,
      lastResyncAt: 0,
    });
    expect(first.lagging).toBe(true);
    expect(first.resync).toBe(false);
    expect(first.gap).toBe(99);
    const held = decodeLagDecision({
      now: 1_000 + DECODE_LAG_HOLD_MS,
      received: 212_413,
      decoded: 212_314,
      decodeQueueSize: 12,
      fps: 1,
      lagSince: first.lagSince,
      lastResyncAt: 0,
    });
    expect(held.resync).toBe(true);
    const debounced = decodeLagDecision({
      now: 1_000 + DECODE_LAG_HOLD_MS + 100,
      received: 212_500,
      decoded: 212_314,
      decodeQueueSize: 12,
      fps: 1,
      lagSince: first.lagSince,
      lastResyncAt: 1_000 + DECODE_LAG_HOLD_MS,
      debounceMs: KEYFRAME_DEBOUNCE_MS,
    });
    expect(debounced.resync).toBe(false);
    expect(rebaselineDecodeCounters(213_377, 213_278)).toEqual({ received: 213_377, decoded: 213_377, gap: 0 });
    expect(
      decodeStallDecision({
        now: 12_000,
        lastReceivedAt: 11_900,
        lastDecodedAt: 11_850,
        keyframeAttempts: 0,
      }),
    ).toEqual({ requestKeyframe: false, reconnect: false });
  });

  it("resyncs on visibility or focus after hide and skips drawing while hidden", async () => {
    expect(shouldSkipVideoDraw(true)).toBe(true);
    expect(shouldSkipVideoDraw(false)).toBe(false);
    expect(shouldResyncOnVisible({ wasHidden: true, visible: true })).toBe(true);
    expect(shouldResyncOnVisible({ wasHidden: false, visible: true })).toBe(false);
    expect(shouldResyncOnVisible({ wasHidden: true, visible: false })).toBe(false);
    const session = await fs.readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    expect(session).toContain("visibilitychange");
    expect(session).toContain("window.addEventListener(\"focus\", onFocus)");
    expect(session).toContain("Focus returning to a still-visible viewer must not resume");
    expect(session).toContain("shouldSkipVideoDraw(pageHidden || readBackgrounded())");
    expect(session).toContain("viewer-state");
    expect(session).toContain("document.addEventListener(\"freeze\", onFreeze)");
    expect(session).toContain("resetDecoder(monitorIndex)");
    expect(session).toContain("requestKeyframe(monitorIndex)");
    expect(session).toContain("rebaselineDecodeCounters");
    expect(session).toContain("playPcm(frame.payload");
    expect(session).not.toContain("audioSocket.close()");
  });

  it("shows rx/dec gap, lag milliseconds, and decode queue size on the stats line", () => {
    const snapshot = statsSnapshot({
      decodedByMonitor: { 0: 1 },
      bytes: 40_000,
      elapsedMs: 1000,
      codec: "H.264",
      received: 213_377,
      decoded: 213_278,
      decodeErrors: 0,
      decodeQueueSize: 9,
    });
    expect(snapshot.gap).toBe(99);
    expect(snapshot.lagMs).toBe(99_000);
    expect(snapshot.decodeQueueSize).toBe(9);
    expect(formatLiveStats(1, 0.3, "H.264", snapshot)).toContain("rx 213377");
    expect(formatLiveStats(1, 0.3, "H.264", snapshot)).not.toContain("gap 99");
    expect(viewerProblemPills(snapshot).map((pill) => pill.label)).toContain("Frame gaps 99");
    expect(viewerProblemPills({ ...snapshot, lagMs: 120 }).some((pill) => pill.label.startsWith("Lag "))).toBe(true);
    expect(formatLiveStats(12, 1.5, "H.264", { received: 10, decoded: 9, decodeErrors: 1 })).toContain("rx 10");
  });

  it("does not treat a steady decode gap as healthy Live", () => {
    expect(decodeCatchingUp({ received: 213_377, decoded: 213_278, fps: 1 })).toBe(true);
    expect(decodeCatchingUp({ received: 100, decoded: 100, fps: 1, decodeQueueSize: 0, lagMs: 0 })).toBe(false);
    expect(
      liveViewerStatusLabel({
        live: true,
        catchingUp: true,
        engine: "webrtc",
        transport: "webrtc",
        status: "Live",
        showPreview: false,
        replacedByViewer: false,
        replacedMessage: "replaced",
      }),
    ).toBe("Catching up / resyncing");
    expect(
      liveViewerStatusLabel({
        live: true,
        catchingUp: false,
        engine: "webrtc",
        transport: "webrtc",
        status: "Live",
        showPreview: false,
        replacedByViewer: false,
        replacedMessage: "replaced",
      }),
    ).toContain("Live WebRTC Connected");
    expect(
      liveViewerStatusLabel({
        live: false,
        catchingUp: false,
        engine: "webrtc",
        status: "Idle",
        showPreview: false,
        replacedByViewer: false,
        replacedMessage: "replaced",
      }),
    ).toBe("Idle");
  });

  it("flushes server logs promptly and keeps writing after rotation", async () => {
    enableUnbufferedStdio();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dhd-server-log-"));
    const filePath = path.join(dir, "logs", "darkhelpdesk-server.log");
    expect(serverLogPath(dir)).toBe(filePath);
    const log = new DurableServerLog(filePath, 80);
    log.append("first line");
    expect(await fs.readFile(filePath, "utf8")).toContain("first line");
    log.append("second line that should fill the tiny log cap for rotation");
    log.append("third line after the cap is exceeded");
    const rotated = await fs.readFile(`${filePath}.1`, "utf8").catch(() => "");
    const current = await fs.readFile(filePath, "utf8");
    expect(`${rotated}\n${current}`).toContain("second line");
    expect(current).toContain("third line after the cap is exceeded");
    await fs.rename(filePath, `${filePath}.moved`);
    log.append("after external rotate");
    expect(await fs.readFile(filePath, "utf8")).toContain("after external rotate");
    log.close();

    const installed = installServerLogging({ cwd: dir, heartbeatMs: 0, wrapConsole: false });
    loggingStops.push(installed.stop);
    installed.log.append("durable install line");
    expect(await fs.readFile(serverLogPath(dir), "utf8")).toContain("durable install line");
    const index = await fs.readFile(path.join(root, "server/src/index.ts"), "utf8");
    expect(index).toContain("installServerLogging()");
    const source = await fs.readFile(path.join(root, "server/src/logs/serverLog.ts"), "utf8");
    expect(source).toContain("setBlocking");
    expect(source).toContain("fsyncSync");
    expect(source).toContain("[server] alive");
  });

  it("matches the stage and letterbox to the dark panel background", async () => {
    const page = await fs.readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const css = await fs.readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(page).toContain("desktop-stage");
    expect(page).toContain("desktop-viewer-canvas");
    expect(page).toContain("desktop-stage-fit-window");
    expect(page).toContain("desktop-stage-fit-width");
    expect(page).toContain("desktop-monitor-tile");
    expect(page).not.toContain("desktop-live bg-black");
    expect(page).not.toContain("friend PC");
    expect(css).toContain(".desktop-stage canvas");
    expect(css).toContain("background: var(--panel)");
    expect(css).toContain(".desktop-monitor-tile");
    expect(css).toContain(".mobile-desktop-zoom-clip");
    expect(css).toMatch(/\.mobile-desktop-zoom-clip \{[^}]*background: var\(--panel\);/s);
    expect(css).not.toMatch(/\.desktop-live \{[^}]*background:\s*#000/s);
  });
});
