import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  applyTrackpadDelta,
  clamp01,
  isTrackpadDoubleTap,
  isTrackpadTap,
  loupeCropRect,
  loupePlacement,
  typedCharactersFromInput,
} from "../client/src/mobileTrackpad.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("mobile remote desktop trackpad and loupe math", () => {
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

  it("crops a 2.5x loupe around the cursor and keeps the sample on-canvas", () => {
    const center = loupeCropRect(1920, 1080, 0.5, 0.5);
    expect(center.sw).toBeCloseTo(136 / 2.5, 5);
    expect(center.sh).toBeCloseTo(136 / 2.5, 5);
    expect(center.sx).toBeCloseTo(960 - center.sw / 2, 5);
    expect(center.sy).toBeCloseTo(540 - center.sh / 2, 5);

    const corner = loupeCropRect(1920, 1080, 0, 0);
    expect(corner.sx).toBe(0);
    expect(corner.sy).toBe(0);

    const far = loupeCropRect(1920, 1080, 1, 1);
    expect(far.sx).toBeCloseTo(1920 - far.sw, 5);
    expect(far.sy).toBeCloseTo(1080 - far.sh, 5);
  });

  it("places the loupe away from the thumb and extracts newly typed characters", () => {
    const topRight = loupePlacement({ cursorX: 40, cursorY: 180, viewportWidth: 390, viewportHeight: 220 });
    expect(topRight.left).toBeGreaterThan(200);
    const topLeft = loupePlacement({ cursorX: 340, cursorY: 180, viewportWidth: 390, viewportHeight: 220 });
    expect(topLeft.left).toBeLessThan(40);
    expect(typedCharactersFromInput("", "ab")).toBe("ab");
    expect(typedCharactersFromInput("a", "ab")).toBe("b");
  });

  it("mounts the mobile trackpad deck only in the mobile Desktop tab", async () => {
    const desktopTab = await readFile(path.join(root, "client/src/components/mobile/MobileDesktopTab.tsx"), "utf8");
    const deck = await readFile(path.join(root, "client/src/components/mobile/MobileTrackpadDeck.tsx"), "utf8");
    const layout = await readFile(path.join(root, "client/src/components/Layout.tsx"), "utf8");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(desktopTab).toContain("<MobileTrackpadDeck");
    expect(deck).toContain("Keyboard");
    expect(deck).toContain("Magnify");
    expect(deck).toContain("Left Click");
    expect(deck).toContain("Right Click");
    expect(deck).toContain("Enable Control");
    expect(deck).toContain('autoComplete="off"');
    expect(deck).toContain("spellCheck={false}");
    expect(layout).not.toContain("MobileTrackpadDeck");
    expect(page).toContain("sendRemote:");
    expect(desktopTab).not.toContain("friend PC");
    expect(deck).not.toContain("friend PC");
  });
});
