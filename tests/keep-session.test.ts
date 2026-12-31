import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LIVE_SESSION_RETURN_LABEL,
  shouldKeepDesktopMounted,
  shouldPauseDecodeWhileAway,
  shouldShowLiveSessionReturn,
  shouldShowMiniPlayer,
} from "../client/src/keepSession.js";
import { DEFAULT_FEATURE_FLAGS, readFeatureFlagsFromSearch } from "../client/src/featureFlags.js";
import { readFeatureFlags, streamerFlagArgs } from "../server/src/remote/feature-flags.js";
import {
  isStreamerProcessName,
  moduleScriptTouchesStreamer,
  shouldBlockStreamerKill,
  streamerQueryConn,
} from "../server/src/remote/keep-session.js";
import { PROCESS_QUERY_SCRIPT, LOAD_QUERY_SCRIPT } from "../server/src/processes/script.js";
import { killProcessScript } from "../server/src/processes/script.js";

const root = path.resolve(import.meta.dirname, "..");

describe("keep session across modules", () => {
  it("keeps the desktop page mounted while a live session is away", () => {
    expect(shouldKeepDesktopMounted({ keepSession: true, desktopKept: true, live: true, onDesktop: false })).toBe(true);
    expect(shouldKeepDesktopMounted({ keepSession: false, desktopKept: true, live: true, onDesktop: false })).toBe(true);
    expect(shouldKeepDesktopMounted({ keepSession: true, desktopKept: false, live: true, onDesktop: false })).toBe(true);
    expect(shouldShowLiveSessionReturn({ keepSession: true, live: true, onDesktop: false })).toBe(true);
    expect(shouldShowLiveSessionReturn({ keepSession: false, live: true, onDesktop: false })).toBe(false);
    expect(shouldShowMiniPlayer({ keepSession: true, live: true, onDesktop: false })).toBe(true);
    expect(shouldShowMiniPlayer({ keepSession: false, live: true, onDesktop: false })).toBe(true);
    expect(shouldPauseDecodeWhileAway({ keepSession: true, onDesktopRoute: false, documentHidden: false, miniPlayerVisible: true })).toBe(false);
    expect(LIVE_SESSION_RETURN_LABEL).toBe("Live session — return");
  });

  it("pauses decode while another module is open and restores v1.22.1 when the flag is off", () => {
    expect(shouldPauseDecodeWhileAway({ keepSession: true, onDesktopRoute: false, documentHidden: false })).toBe(true);
    expect(shouldPauseDecodeWhileAway({ keepSession: true, onDesktopRoute: true, documentHidden: false })).toBe(false);
    expect(shouldPauseDecodeWhileAway({ keepSession: false, onDesktopRoute: false, documentHidden: false })).toBe(false);
  });

  it("wires persist, pause/resume, and the return indicator in the viewer", async () => {
    const layout = await readFile(path.join(root, "client/src/components/Layout.tsx"), "utf8");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    const hub = await readFile(path.join(root, "client/src/components/mobile/MobileHubScreen.tsx"), "utf8");
    const store = await readFile(path.join(root, "client/src/components/DesktopSessionContext.tsx"), "utf8");
    expect(layout).toContain("<DesktopPage persist />");
    expect(layout).toContain("LIVE_SESSION_RETURN_LABEL");
    expect(layout).toContain("shouldKeepDesktopMounted");
    expect(page).toContain("if (!persist) void disconnect()");
    expect(page).toContain("setDecodePaused");
    expect(page).toContain("shouldPauseDecodeWhileAway");
    expect(session).toContain("setDecodePaused");
    expect(session).toContain("resyncLiveVideo()");
    expect(hub).toContain("keepLiveDesktop");
    expect(hub).toContain("LIVE_SESSION_RETURN_LABEL");
    expect(store).toContain("sessionId");
  });

  it("defaults the keep-session flag on and exposes a kill switch", () => {
    expect(DEFAULT_FEATURE_FLAGS.keepSession).toBe(true);
    expect(readFeatureFlagsFromSearch("?keep-session=0").keepSession).toBe(false);
    expect(readFeatureFlags({ DHD_KEEP_SESSION: "0" }).keepSession).toBe(false);
    expect(streamerFlagArgs({ ...DEFAULT_FEATURE_FLAGS, keepSession: false })).toContain("--keep-session=false");
  });
});

describe("module SSH must not reset the live stream", () => {
  it("queries the streamer on the dedicated session connection when keep-session is on", () => {
    const pooled = { id: "pool" } as never;
    const session = { id: "session" } as never;
    expect(streamerQueryConn({ keepSession: true, sessionConn: session, pooledConn: pooled })).toBe(session);
    expect(streamerQueryConn({ keepSession: false, sessionConn: session, pooledConn: pooled })).toBe(pooled);
    expect(streamerQueryConn({ keepSession: true, sessionConn: null, pooledConn: pooled })).toBe(pooled);
  });

  it("never lets Processes scripts start, stop, or kill the streamer while a session is live", async () => {
    const routes = await readFile(path.join(root, "server/src/processes/routes.ts"), "utf8");
    expect(routes).toContain("streamerQueryConn");
    expect(routes).toContain("sessionForHost");
    expect(routes).not.toContain("webrtc/stop");
    expect(routes).not.toContain("webrtc/start");
    expect(routes).not.toContain("webrtcOrphanCleanupScript");
    expect(routes).not.toContain("startWebrtcScript");
    expect(moduleScriptTouchesStreamer(PROCESS_QUERY_SCRIPT)).toBe(false);
    expect(moduleScriptTouchesStreamer(LOAD_QUERY_SCRIPT)).toBe(false);
    expect(isStreamerProcessName("dhd-webrtc.exe")).toBe(true);
    expect(shouldBlockStreamerKill({ keepSession: true, liveSession: true, name: "dhd-webrtc.exe" })).toBe(true);
    expect(shouldBlockStreamerKill({ keepSession: false, liveSession: true, name: "dhd-webrtc.exe" })).toBe(false);
    expect(killProcessScript({ pid: 4242, tree: false, expectedName: "chrome.exe" })).not.toContain("dhd-webrtc");
  });

  it("keeps a late streamer control hello from replacing the live viewer", async () => {
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    expect(session).toContain("KeepSession");
    expect(session).toContain("isControlHello");
    expect(session).toContain("helloWait = 2 * time.Second");
    expect(session).toContain("handleControlConn");
  });
});
