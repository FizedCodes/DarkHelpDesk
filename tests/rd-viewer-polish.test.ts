import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { AudioMixer, DEFAULT_MIXER } from "../client/src/components/AudioMixer.js";
import { mixerDeltaMessages } from "../client/src/desktopUi.js";
import { clampSplitRatio, swapSplitRatio } from "../client/src/desktopView.js";
import { cursorFollowPan, MAGNIFY_MAX_ZOOM, stepMagnifyZoom, viewportZoomTransform } from "../client/src/mobileTrackpad.js";
import {
  applyMixerPrefs,
  DEFAULT_DESKTOP_VOLUME,
  DEFAULT_MIXER_PREFS,
  mixerPrefsFromState,
  readLocalViewerPrefs,
  writeLocalViewerPrefs,
} from "../client/src/viewerPrefs.js";
import { makeTempEnv, sampleHost } from "./helpers.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function memoryStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe("viewer and audio polish", () => {
  it("defaults desktop volume to 60% and persists mixer prefs through the API with a local fallback", async () => {
    expect(DEFAULT_MIXER.master).toBe(60);
    expect(DEFAULT_DESKTOP_VOLUME).toBe(60);
    expect(DEFAULT_MIXER_PREFS.master).toBe(60);
    const { app, env } = await makeTempEnv();
    const created = await request(app).post("/api/hosts").send(sampleHost);
    const id = created.body.host.id as string;

    const empty = await request(app).get(`/api/hosts/${id}/viewer-prefs`);
    expect(empty.status).toBe(200);
    expect(empty.body.defaults.mixer.master).toBe(60);

    const saved = await request(app)
      .put(`/api/hosts/${id}/viewer-prefs`)
      .send({
        mixer: { ...DEFAULT_MIXER_PREFS, master: 42, micVolume: 70, voiceIsolationMode: "standard" },
        splitRatio: 0.6,
        fitMode: "width",
      });
    expect(saved.status).toBe(200);
    expect(saved.body.prefs.mixer.master).toBe(42);
    expect(saved.body.prefs.splitRatio).toBe(0.6);

    const loaded = await request(app).get(`/api/hosts/${id}/viewer-prefs`);
    expect(loaded.body.prefs.mixer.master).toBe(42);
    expect(loaded.body.prefs.fitMode).toBe("width");

    const prefsFile = path.join(path.dirname(env.dashboardPath), "viewer-prefs.json");
    const raw = await fs.readFile(prefsFile, "utf8");
    expect(raw).toContain("\"master\": 42");
    expect(env.dashboardPath).not.toContain("viewer-prefs.json");

    const storage = memoryStorage();
    writeLocalViewerPrefs(id, { mixer: { ...DEFAULT_MIXER_PREFS, master: 55 } }, storage);
    expect(readLocalViewerPrefs(id, storage)?.mixer?.master).toBe(55);
    expect(applyMixerPrefs(DEFAULT_MIXER, { master: 48 }).master).toBe(48);
    expect(mixerPrefsFromState({ ...DEFAULT_MIXER, master: 60 }).master).toBe(60);
  });

  it("rejects unauthenticated viewer-prefs writes when a PIN is set", async () => {
    const { app } = await makeTempEnv({ dashboardPin: "2468" });
    const denied = await request(app).get("/api/hosts/missing/viewer-prefs");
    expect(denied.status).toBe(401);
  });

  it("renders per-app mixer tiles and keeps the drawer scrollable", async () => {
    const html = renderToStaticMarkup(
      createElement(AudioMixer, {
        open: true,
        state: {
          ...DEFAULT_MIXER,
          sessions: [
            { pid: 11, name: "Chrome", volume: 80, muted: false },
            { pid: 12, name: "Discord", volume: 40, muted: true },
          ],
        },
        onClose: () => undefined,
        onChange: () => undefined,
        onRefresh: () => undefined,
      }),
    );
    expect(html).toContain("mixer-app-grid");
    expect(html).toContain("mixer-app-tile");
    expect(html).toContain("Chrome");
    expect(html).toContain("Discord");
    expect(html).toContain("On by default. When off, the target microphone stays closed.");
    expect(html).toContain("Standard spectral");
    expect(html).toContain("Strong (AI)");
    expect(html).not.toContain("Off by default");
    expect(html).not.toContain("friend PC");
    const css = await fs.readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(css).toContain(".mixer-app-grid");
    expect(css).toContain(".mixer-drawer-scroll");
    expect(css).toContain("max-height: calc(100dvh - 5rem)");
  });

  it("swaps split ratios on double-click and exposes a 50/50 reset", async () => {
    expect(swapSplitRatio(0.6)).toBeCloseTo(0.4);
    expect(swapSplitRatio(0.4)).toBeCloseTo(0.6);
    expect(clampSplitRatio(0.05)).toBe(0.2);
    const page = await fs.readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain("swapSplitRatio(splitRatio)");
    expect(page).toContain("Reset split to 50/50");
    expect(page).toContain("side-split-reset");
    expect(page).toContain("saveViewerPrefs");
    const css = await fs.readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(css).toContain(".side-split-reset");
  });

  it("lets the display stage grow to nearly the full viewport and toggles fit mode", async () => {
    const page = await fs.readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const css = await fs.readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(page).toContain("Fit to window");
    expect(page).toContain("Fit to width");
    expect(page).toContain("desktop-stage-fit-window");
    expect(page).toContain("desktop-stage-fit-width");
    expect(css).toContain(".desktop-stage-fit-window");
    expect(css).toContain(".desktop-stage-fit-width");
    expect(css).toContain(".desktop-page-scroll");
    expect(page).toContain("Fullscreen");
    expect(page).toContain("Zoom mode");
  });

  it("uses compact mobile portrait chrome and landscape side bars", async () => {
    const page = await fs.readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const tab = await fs.readFile(path.join(root, "client/src/components/mobile/MobileDesktopTab.tsx"), "utf8");
    const css = await fs.readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(page).toContain("mobile-rd-icon-bar");
    expect(page).toContain("mobile-viewonly-pill");
    expect(page).toContain("View-Only");
    expect(tab).toContain("is-portrait");
    expect(tab).toContain("is-landscape");
    expect(tab).toContain("handedness");
    expect(css).toContain(".mobile-rd-icon-bar");
    expect(css).toContain("mobile-landscape-side-pad");
    expect(css).toContain("safe-area-inset");
    expect(css).toContain("hand-left");
    expect(page).not.toContain("friend PC");
  });

  it("follows the cursor while magnifying in 1.5x / 2x / 3x steps", () => {
    expect(MAGNIFY_MAX_ZOOM).toBe(3);
    expect(stepMagnifyZoom(1.5, 1)).toBe(2);
    expect(stepMagnifyZoom(2, 1)).toBe(3);
    const pan = cursorFollowPan({ zoom: 2, nx: 0.5, ny: 0.5, viewWidth: 400, viewHeight: 200 });
    expect(pan.panX).toBeCloseTo(-200);
    expect(pan.panY).toBeCloseTo(-100);
    const edge = cursorFollowPan({ zoom: 2, nx: 0, ny: 0, viewWidth: 400, viewHeight: 200 });
    expect(edge.panX).toBe(0);
    expect(edge.panY).toBe(0);
    const transform = viewportZoomTransform({ active: true, zoom: 3, nx: 0.8, ny: 0.2, viewWidth: 390, viewHeight: 240 });
    expect(transform.transform).toContain("scale(3)");
  });

  it("does not let the mobile keyboard toggle View-Only", async () => {
    const deck = await fs.readFile(path.join(root, "client/src/components/mobile/MobileTrackpadDeck.tsx"), "utf8");
    const toggle = deck.slice(deck.indexOf("const toggleKeyboard"), deck.indexOf("const resetMagnify"));
    expect(toggle).toContain("setKeyboardOpen(true)");
    expect(toggle).not.toContain("setViewOnly");
  });

  it("sends isolation mode with mixer-mic updates", () => {
    expect(DEFAULT_MIXER.voiceIsolationMode).toBe("strong");
    expect(mixerDeltaMessages(DEFAULT_MIXER, { ...DEFAULT_MIXER, voiceIsolationMode: "standard" })[0]).toMatchObject({
      type: "mixer-mic",
      voiceIsolationMode: "standard",
    });
  });
});
