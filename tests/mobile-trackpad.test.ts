import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyTrackpadDelta,
  clamp01,
  clampMagnifyZoom,
  isTrackpadDoubleTap,
  isTrackpadTap,
  MAGNIFY_DEFAULT_ZOOM,
  MAGNIFY_MAX_ZOOM,
  MAGNIFY_MIN_ZOOM,
  stepMagnifyZoom,
  typedCharactersFromInput,
  viewportZoomTransform,
} from "../client/src/mobileTrackpad.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("mobile remote desktop trackpad and viewport zoom math", () => {
  it("applies relative trackpad deltas and clamps the normalized cursor to 0..1", () => {
    expect(clamp01(-0.2)).toBe(0);
    expect(clamp01(1.4)).toBe(1);
    expect(applyTrackpadDelta({ nx: 0.5, ny: 0.5 }, 39, -22, 390, 220)).toEqual({
      nx: 0.6,
      ny: 0.4,
    });
    expect(applyTrackpadDelta({ nx: 0.98, ny: 0.02 }, 40, -40, 200, 200)).toEqual({
      nx: 1,
      ny: 0,
    });
  });

  it("classifies taps and double-taps from travel and timing", () => {
    expect(isTrackpadTap({ dx: 3, dy: 4, elapsedMs: 120 })).toBe(true);
    expect(isTrackpadTap({ dx: 18, dy: 0, elapsedMs: 120 })).toBe(false);
    expect(isTrackpadTap({ dx: 1, dy: 1, elapsedMs: 400 })).toBe(false);
    expect(isTrackpadDoubleTap({ elapsedMs: 180, dx: 0.01, dy: 0.01 })).toBe(true);
    expect(isTrackpadDoubleTap({ elapsedMs: 500, dx: 0, dy: 0 })).toBe(false);
  });

  it("zooms the live video stage around the cursor in 0.5x steps from 1.5x to 4x", () => {
    expect(MAGNIFY_DEFAULT_ZOOM).toBe(2);
    expect(clampMagnifyZoom(2)).toBe(2);
    expect(clampMagnifyZoom(1.2)).toBe(MAGNIFY_MIN_ZOOM);
    expect(clampMagnifyZoom(4.4)).toBe(MAGNIFY_MAX_ZOOM);
    expect(stepMagnifyZoom(2, 1)).toBe(3);
    expect(stepMagnifyZoom(2, -1)).toBe(1.5);
    expect(stepMagnifyZoom(1.5, -1)).toBe(1.5);
    expect(stepMagnifyZoom(3, 1)).toBe(3);

    expect(viewportZoomTransform({ active: false, zoom: 2, nx: 0.25, ny: 0.75 })).toEqual({
      transform: "none",
      transformOrigin: "50% 50%",
    });
    const centered = viewportZoomTransform({ active: true, zoom: 2, nx: 0.5, ny: 0.5, viewWidth: 390, viewHeight: 220 });
    expect(centered.transformOrigin).toBe("0 0");
    expect(centered.transform).toContain("scale(2)");
    expect(centered.transform).toContain("translate(");
  });

  it("extracts newly typed characters from the hidden keyboard field", () => {
    expect(typedCharactersFromInput("", "ab")).toBe("ab");
    expect(typedCharactersFromInput("a", "ab")).toBe("b");
  });

  it("mounts the mobile trackpad deck only in the mobile Desktop tab", async () => {
    const desktopTab = await readFile(path.join(root, "client/src/components/mobile/MobileDesktopTab.tsx"), "utf8");
    const deck = await readFile(path.join(root, "client/src/components/mobile/MobileTrackpadDeck.tsx"), "utf8");
    const layout = await readFile(path.join(root, "client/src/components/Layout.tsx"), "utf8");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(desktopTab).toContain("<MobileTrackpadDeck");
    expect(desktopTab).toContain("mobile-desktop-zoom-stage");
    expect(desktopTab).toContain("persist");
    expect(desktopTab).toContain("mobile");
    expect(desktopTab).toContain("<DesktopPage");
    expect(desktopTab).not.toContain("Grab Screenshot");
    expect(deck).toContain("Keyboard");
    expect(deck).toContain("Magnify");
    expect(deck).toContain("Left Click");
    expect(deck).toContain("Right Click");
    expect(deck).not.toContain("Enable Control");
    expect(deck).not.toContain("mobile-enable-control");
    expect(deck).toContain('autoComplete="off"');
    expect(deck).toContain("spellCheck={false}");
    expect(deck).toContain("focus({ preventScroll: true })");
    expect(deck).not.toContain("requestAnimationFrame");
    expect(deck).not.toContain("setTimeout(() => keyboardRef.current?.focus()");
    expect(deck).toContain("viewportZoomTransform");
    expect(deck).toContain("Reset");
    expect(deck).not.toContain("setViewOnly(false);\n    setKeyboardOpen(true)");
    expect(deck).not.toContain("if (snapshot.viewOnly) actions?.setViewOnly(false);\n    setKeyboardOpen(true);");
    expect(css).toContain(".mobile-desktop-zoom-clip");
    expect(css).toContain("position: fixed");
    expect(css).not.toContain("left: -9999px");
    expect(layout).not.toContain("MobileTrackpadDeck");
    expect(page).toContain("sendRemote:");
    expect(page).toContain("Controls");
    expect(page).toContain("primaryMonitorId(monitors)");
    expect(page).toContain("mobile-monitor-row");
    expect(page).toContain("mobile-audio-pill");
    expect(page).toContain("portalMobileSheet");
    expect(page).toContain("createPortal");
    expect(page).toContain('aria-label="Remote Desktop engine"');
    const mobileBar = page.slice(page.indexOf('className="mobile-rd-bar"'), page.indexOf("Connect"));
    expect(mobileBar).not.toContain("engine-toggle");
    expect(desktopTab).not.toContain("friend PC");
    expect(deck).not.toContain("friend PC");
  });
});
