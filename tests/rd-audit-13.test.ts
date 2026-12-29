import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_MIXER } from "../client/src/components/AudioMixer.js";
import {
  consumeConsoleDrag,
  createConsoleScrollState,
  shouldSuppressConsoleClick,
  stepConsoleMomentum,
} from "../client/src/consoleScroll.js";
import {
  combinedMonitorAspect,
  isVirtualSession0Monitor,
  resolveSelectedMonitor,
  shouldAcceptMonitorList,
} from "../client/src/desktopMonitors.js";
import { isDesktopViewerRoute, sessionViewOnly, shouldEnterMiniPlayer } from "../client/src/desktopViewOnly.js";
import { clickHoldDelayMs, TRACKPAD_CLICK_HOLD_MS } from "../client/src/mobileTrackpad.js";
import {
  applySavedSessions,
  mixerPrefsFromState,
  savedSessionPref,
  savedSessionRestoreMessages,
  sessionPrefKey,
  waitForViewerPrefs,
} from "../client/src/viewerPrefs.js";
import { createHostPromiseGate } from "../server/src/remote/hostGate.js";
import {
  interactiveMonitorScript,
  isVirtualSession0Monitor as serverVirtualMonitor,
  monitorCleanupScript,
  monitorWorkDir,
} from "../server/src/remote/monitors.js";
import { queryRemoteMonitors } from "../server/src/remote/vnc.js";
import { createFakeConn } from "./fake-ssh.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const dual = [
  { id: "monitor-1", name: "DISPLAY1", x: 0, y: 0, width: 1920, height: 1080, primary: false },
  { id: "monitor-2", name: "DISPLAY2", x: 1920, y: 0, width: 1920, height: 1080, primary: true },
];

describe("RD audit 13: mobile control, monitors, mixer, console, trackpad, fit", () => {
  it("treats the mobile Desktop tab as the live viewer route and never enters mini-player view-only", async () => {
    expect(isDesktopViewerRoute({ mobile: true, pathname: "/" })).toBe(true);
    expect(isDesktopViewerRoute({ pathname: "/desktop" })).toBe(true);
    expect(isDesktopViewerRoute({ pathname: "/" })).toBe(false);
    expect(shouldEnterMiniPlayer({ persist: true, mobile: true, onDesktopRoute: false, status: "Live" })).toBe(false);
    expect(shouldEnterMiniPlayer({ persist: true, mobile: false, onDesktopRoute: false, status: "Live" })).toBe(true);
    expect(sessionViewOnly({ viewOnly: false, miniPlayerActive: false })).toBe(false);
    expect(sessionViewOnly({ viewOnly: false, miniPlayerActive: true })).toBe(true);
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    expect(page).toContain("isDesktopViewerRoute({ popout, mobile, pathname: location.pathname })");
    expect(page).toContain("if (!persist || mobile) return;");
    expect(page).toContain("sessionViewOnly({ viewOnly: viewOnlyRef.current, miniPlayerActive: miniPlayerActiveRef.current })");
    expect(session).toContain('msg?.type === "mouse" || msg?.type === "button" || msg?.type === "wheel" || msg?.type === "key"');
    expect(session).toContain("!viewGate.allowsInput()");
  });

  it("isolates monitor queries, rejects the WinDisc fallback, and never shrinks a known list", async () => {
    const first = monitorWorkDir("DarkHelpDesk-Mon-aaa");
    const second = monitorWorkDir("DarkHelpDesk-Mon-bbb");
    expect(first).not.toBe(second);
    expect(interactiveMonitorScript("DarkHelpDesk-Mon-aaa")).toContain(first);
    expect(interactiveMonitorScript("DarkHelpDesk-Mon-aaa")).not.toContain("C:\\Windows\\Temp\\dt-mon\\bounds.txt");
    expect(monitorCleanupScript("DarkHelpDesk-Mon-aaa")).toContain(first);
    expect(monitorCleanupScript("DarkHelpDesk-Mon-aaa")).not.toContain("DarkHelpDesk-Mon-*");
    expect(isVirtualSession0Monitor([{ name: "WinDisc", width: 1024, height: 768 }])).toBe(true);
    expect(serverVirtualMonitor([{ id: "monitor-1", name: "WinDisc", x: 0, y: 0, width: 1024, height: 768, primary: true }])).toBe(true);
    expect(shouldAcceptMonitorList(dual, [{ id: "monitor-1", name: "WinDisc", x: 0, y: 0, width: 1024, height: 768, primary: true }])).toBe(false);
    expect(shouldAcceptMonitorList(dual, [dual[0]!])).toBe(false);
    expect(shouldAcceptMonitorList(dual, dual, { fromStreamer: true, live: true })).toBe(true);
    expect(resolveSelectedMonitor("monitor-2", [dual[0]!])).toBe("monitor-1");
    expect(resolveSelectedMonitor("monitor-2", dual)).toBe("monitor-2");

    const scripts: string[] = [];
    const conn = createFakeConn((script) => {
      scripts.push(script);
      if (script.includes("Register-ScheduledTask")) {
        return { stdout: "\\\\.\\DISPLAY1|0|0|1920|1080|0\r\n\\\\.\\DISPLAY2|1920|0|1920|1080|1\r\n" };
      }
      return { stdout: "" };
    });
    const host = { id: "host-mon" } as never;
    const [a, b] = await Promise.all([
      queryRemoteMonitors(conn, { host, ssh: { withSsh: async () => [] } as never }),
      queryRemoteMonitors(conn, { host, ssh: { withSsh: async () => [] } as never }),
    ]);
    expect(a).toHaveLength(2);
    expect(b).toHaveLength(2);
    expect(scripts.filter((script) => script.includes("Register-ScheduledTask"))).toHaveLength(1);

    const fallback = createFakeConn((script) => {
      if (script.includes("AllScreens") && !script.includes("Register-ScheduledTask")) {
        return { stdout: "WinDisc|0|0|1024|768|1\r\n" };
      }
      return { stdout: "", code: 1 };
    });
    await expect(queryRemoteMonitors(fallback)).resolves.toEqual([]);

    const vnc = await readFile(path.join(root, "server/src/remote/vnc.ts"), "utf8");
    const routes = await readFile(path.join(root, "server/src/remote/routes.ts"), "utf8");
    expect(vnc).toContain("monitorQueryGate.run");
    expect(vnc).not.toContain("monitorOrphanSweepScript()), { timeoutMs: MONITOR_TIMEOUT_MS }");
    expect(routes).toContain('source: "streamer"');
  });

  it("dedupes per-host streamer starts and sets the connect guard synchronously", async () => {
    const gate = createHostPromiseGate<string>();
    let starts = 0;
    const work = () =>
      gate.run("host-1", async () => {
        starts += 1;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return "session";
      });
    const [first, second] = await Promise.all([work(), work()]);
    expect(first).toBe("session");
    expect(second).toBe("session");
    expect(starts).toBe(1);
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const webrtc = await readFile(path.join(root, "server/src/remote/webrtc.ts"), "utf8");
    expect(page).toContain("if (connectingLockRef.current) return;");
    expect(page).toContain("connectingLockRef.current = true;");
    expect(webrtc).toContain("this.starts.run(host.id");
  });

  it("waits for viewer prefs before attach and restores late mixer settings", async () => {
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve("ready"), 20));
    await expect(waitForViewerPrefs(slow, 200)).resolves.toBe("ready");
    const hung = new Promise<string>(() => undefined);
    await expect(waitForViewerPrefs(hung, 20)).resolves.toBeUndefined();
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain("await waitForViewerPrefs(prefsLoadRef.current)");
    expect(page).toContain("if (live) {");
    expect(page).toContain("savedSessionRestoreMessages");
  });

  it("keys per-app volumes by exe identity, merges closed apps, and sends mixer-app restores", () => {
    expect(sessionPrefKey({ exe: "C:\\\\Program Files\\\\Google\\\\Chrome\\\\chrome.exe", name: "Chrome", pid: 11 })).toBe("chrome.exe");
    expect(sessionPrefKey({ name: "Chrome", pid: 11 })).toBe("chrome");
    const saved = mixerPrefsFromState(
      {
        ...DEFAULT_MIXER,
        sessions: [
          { pid: 11, name: "Chrome", exe: "C:\\\\Apps\\\\chrome.exe", volume: 40, muted: false },
          { pid: 12, name: "Chrome", exe: "C:\\\\Apps\\\\chrome-beta.exe", volume: 70, muted: true },
        ],
      },
      { sessions: { "spotify.exe": { volume: 25, muted: false } } },
    );
    expect(saved.sessions["chrome.exe"]).toEqual({ volume: 40, muted: false });
    expect(saved.sessions["chrome-beta.exe"]).toEqual({ volume: 70, muted: true });
    expect(saved.sessions["spotify.exe"]).toEqual({ volume: 25, muted: false });
    const live = applySavedSessions(
      [{ pid: 44, name: "Chrome", exe: "C:\\\\Apps\\\\chrome.exe", volume: 100, muted: false }],
      saved,
    );
    expect(live[0]?.volume).toBe(40);
    expect(savedSessionPref({ pid: 44, name: "Chrome", exe: "C:\\\\Apps\\\\chrome.exe" }, saved)?.volume).toBe(40);
    expect(savedSessionRestoreMessages([{ pid: 44, name: "Chrome", exe: "C:\\\\Apps\\\\chrome.exe", volume: 100, muted: false }], saved)).toEqual([
      { type: "mixer-app", pid: 44, volume: 40, muted: false },
    ]);
  });

  it("scrolls the console from one-finger drags and refits on visual viewport changes", async () => {
    const state = createConsoleScrollState();
    expect(consumeConsoleDrag(state, 10)).toBe(0);
    expect(consumeConsoleDrag(state, 10)).toBe(1);
    expect(shouldSuppressConsoleClick(state)).toBe(true);
    state.velocity = 0.4;
    expect(stepConsoleMomentum(state, 16)).toBeGreaterThanOrEqual(0);
    const pane = await readFile(path.join(root, "client/src/components/TerminalPane.tsx"), "utf8");
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(pane).toContain("touchmove");
    expect(pane).toContain("term.scrollLines(-lines)");
    expect(pane).toContain("visualViewport");
    expect(pane).toContain("Jump to bottom");
    expect(pane).toContain("mountVisible");
    expect(pane).toContain("window.innerWidth < 768 ? 11 : 13");
    expect(css).toContain(".terminal-toolbar");
    expect(css).toContain("width: 14px !important");
  });

  it("keeps the trackpad free of overlay buttons and uses compact icon controls", async () => {
    const deck = await readFile(path.join(root, "client/src/components/mobile/MobileTrackpadDeck.tsx"), "utf8");
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(deck).not.toContain("Enable Control");
    expect(deck).not.toContain("mobile-enable-control");
    expect(deck).toContain("mobile-rd-icon-btn");
    expect(css).toContain("min-height: 12rem");
    expect(css).not.toContain(".mobile-enable-control");
  });

  it("holds clicks, discards cancelled gestures, and avoids sticky hover", async () => {
    expect(TRACKPAD_CLICK_HOLD_MS).toBe(60);
    expect(clickHoldDelayMs()).toBe(60);
    const deck = await readFile(path.join(root, "client/src/components/mobile/MobileTrackpadDeck.tsx"), "utf8");
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(deck).toContain("clickHoldDelayMs()");
    expect(deck).toContain("finishPointer(event, true)");
    expect(deck).toContain("navigator.vibrate");
    expect(deck).toContain('type="checkbox"');
    expect(deck).toContain("Left click");
    expect(deck).toContain("Right click");
    expect(css).toContain("@media (hover: hover)");
    expect(css).toContain(".mobile-trackpad.is-pressed");
  });

  it("sends a control hello before reading streamer monitors", async () => {
    const webrtc = await readFile(path.join(root, "server/src/remote/webrtc.ts"), "utf8");
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    expect(webrtc).toContain('stream.write(encodeJson({ type: "control" }))');
    expect(webrtc).toContain('msg.type === "ready" || msg.type === "control"');
    expect(session).toContain("isControlHello");
    expect(session).toContain('kind == "control"');
  });

  it("fits the stage to the remaining window or to monitor width", async () => {
    expect(combinedMonitorAspect(dual)).toBeCloseTo(3840 / 1080);
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(page).toContain("combinedMonitorAspect(orderedMonitors)");
    expect(css).toContain(".desktop-page.fit-window:not(.h-full)");
    expect(css).toContain(".desktop-stage-fit-width");
    expect(css).not.toContain("min-height: calc(100vh - 1.25rem)");
  });

  it("ends and saves a split drag on pointer cancel", async () => {
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain("onPointerCancel");
    expect(page).toContain("onLostPointerCapture");
    expect(page).toContain("splitDragRef.current = false");
  });

  it("removes the duplicate speaker icon from the mobile top bar", async () => {
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const barStart = page.indexOf('className="mobile-rd-bar mobile-rd-icon-bar"');
    const bar = page.slice(barStart, page.indexOf(") : (", barStart));
    expect(bar).not.toContain("🔊");
    expect(bar).not.toContain("🔇");
    expect(page).toContain("Audio");
    expect(page).not.toContain("friend PC");
  });
});
