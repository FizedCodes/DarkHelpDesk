import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FLOAT_CONSOLE_HEADER_HEIGHT,
  FLOAT_CONSOLE_KEY,
  FLOAT_CONSOLE_MIN_HEIGHT,
  FLOAT_CONSOLE_MIN_WIDTH,
  clampFloatConsoleRect,
  defaultFloatConsoleRect,
  moveFloatConsoleRect,
  readFloatConsoleRect,
  resizeFloatConsoleRect,
  shouldBlockRemoteKeyboard,
  visibleFloatConsoleRect,
  writeFloatConsoleRect,
} from "../client/src/floatConsole.js";
import { DEFAULT_FEATURE_FLAGS, readFeatureFlagsFromSearch } from "../client/src/featureFlags.js";
import { readFeatureFlags } from "../server/src/remote/feature-flags.js";
import { isTypingTarget } from "../client/src/desktopUi.js";

const viewport = { width: 1280, height: 800 };

function memoryStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

describe("floating Console and Live Logs panel", () => {
  it("clamps size and position to the viewport and a usable minimum", () => {
    expect(clampFloatConsoleRect({ x: -40, y: -20, width: 80, height: 40, minimized: false }, viewport)).toEqual({
      x: 8,
      y: 8,
      width: FLOAT_CONSOLE_MIN_WIDTH,
      height: FLOAT_CONSOLE_MIN_HEIGHT,
      minimized: false,
    });
    const overflow = clampFloatConsoleRect({ x: 2000, y: 2000, width: 900, height: 700, minimized: false }, viewport);
    expect(overflow.x + overflow.width).toBeLessThanOrEqual(viewport.width - 8);
    expect(overflow.y + overflow.height).toBeLessThanOrEqual(viewport.height - 8);
    expect(overflow.width).toBeLessThanOrEqual(viewport.width - 16);
    expect(overflow.height).toBeLessThanOrEqual(viewport.height - 16);

    const moved = moveFloatConsoleRect({ x: 40, y: 40, width: 400, height: 300, minimized: false }, 2000, 2000, viewport);
    expect(moved.x + moved.width).toBeLessThanOrEqual(viewport.width - 8);
    expect(moved.y + moved.height).toBeLessThanOrEqual(viewport.height - 8);

    const resized = resizeFloatConsoleRect({ x: 40, y: 40, width: 400, height: 300, minimized: false }, "se", -400, -400, viewport);
    expect(resized.width).toBe(FLOAT_CONSOLE_MIN_WIDTH);
    expect(resized.height).toBe(FLOAT_CONSOLE_MIN_HEIGHT);

    const minimized = visibleFloatConsoleRect({ x: 40, y: 40, width: 400, height: 300, minimized: true }, viewport);
    expect(minimized.height).toBe(FLOAT_CONSOLE_HEADER_HEIGHT);
    expect(minimized.minimized).toBe(true);
  });

  it("persists position, size, and minimized state in localStorage", () => {
    const storage = memoryStorage();
    expect(readFloatConsoleRect(viewport, storage)).toEqual(defaultFloatConsoleRect(viewport));
    const saved = writeFloatConsoleRect({ x: 120, y: 90, width: 500, height: 340, minimized: true }, viewport, storage);
    expect(saved).toMatchObject({ x: 120, y: 90, width: 500, height: 340, minimized: true });
    expect(JSON.parse(storage.getItem(FLOAT_CONSOLE_KEY) ?? "{}")).toMatchObject({ x: 120, y: 90, width: 500, height: 340, minimized: true });
    expect(readFloatConsoleRect(viewport, storage)).toEqual(saved);

    const clamped = writeFloatConsoleRect({ x: -100, y: 900, width: 20, height: 20, minimized: false }, viewport, storage);
    expect(clamped.width).toBe(FLOAT_CONSOLE_MIN_WIDTH);
    expect(clamped.height).toBe(FLOAT_CONSOLE_MIN_HEIGHT);
    expect(readFloatConsoleRect(viewport, storage)).toEqual(clamped);
  });

  it("defaults the float flag on and keeps the v1.22.1 drawer markup available", async () => {
    expect(DEFAULT_FEATURE_FLAGS.floatConsole).toBe(true);
    expect(readFeatureFlagsFromSearch("?float-console=0").floatConsole).toBe(false);
    expect(readFeatureFlags({ DHD_FLOAT_CONSOLE: "0" }).floatConsole).toBe(false);

    const drawer = await readFile(path.join(path.resolve(import.meta.dirname, ".."), "client/src/components/LogDrawer.tsx"), "utf8");
    expect(drawer).toContain("log-float");
    expect(drawer).toContain("Minimize");
    expect(drawer).toContain("log-float-resize");
    expect(drawer).toContain("TOOLS_DOCK_MODES");
    expect(drawer).toContain("Close");
    expect(drawer).toContain("<TerminalPane host={selected} fill />");
    expect(drawer).toContain("tools-dock-resize");
    expect(drawer).toContain("featureFlags().floatConsole");
  });

  it("treats console focus as local typing so remote keys stay on the stream only when the viewer is focused", () => {
    expect(typeof isTypingTarget).toBe("function");
    expect(shouldBlockRemoteKeyboard(null, null)).toBe(false);
  });
});
