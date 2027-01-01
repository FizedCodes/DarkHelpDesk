import { describe, expect, it } from "vitest";
import { DEFAULT_FEATURE_FLAGS, readFeatureFlagsFromSearch } from "../client/src/featureFlags.js";
import { streamerFlagArgs } from "../server/src/remote/feature-flags.js";
import {
  chooseFollowIndex,
  defaultPriorityMode,
  dwellClick,
  dwellHover,
  emptyDwell,
  followViewKind,
  mostVisibleIndex,
  rectVisibleArea,
  resolvePriorityMonitor,
} from "../client/src/viewerPriority.js";

describe("v1.23.1 viewer priority and CPU backoff flags", () => {
  it("defaults Follow my view on and honors kill-switch query keys", () => {
    expect(DEFAULT_FEATURE_FLAGS.viewerPriority).toBe(true);
    expect(DEFAULT_FEATURE_FLAGS.cpuBackoff).toBe(true);
    expect(defaultPriorityMode(true)).toBe("follow");
    expect(defaultPriorityMode(false)).toBe("auto");
    expect(readFeatureFlagsFromSearch("?viewer-priority=0").viewerPriority).toBe(false);
    expect(readFeatureFlagsFromSearch("?cpu-backoff=0").cpuBackoff).toBe(false);
    expect(streamerFlagArgs({ ...DEFAULT_FEATURE_FLAGS, viewerPriority: false, cpuBackoff: false })).toContain("--viewer-priority=false");
    expect(streamerFlagArgs({ ...DEFAULT_FEATURE_FLAGS, viewerPriority: false, cpuBackoff: false })).toContain("--cpu-backoff=false");
  });

  it("picks the followed monitor from the viewer layout", () => {
    expect(followViewKind({ monitor: "DISPLAY2", layout: "side", zoomed: false })).toBe("single");
    expect(followViewKind({ monitor: "all", layout: "native", zoomed: false })).toBe("native");
    expect(followViewKind({ monitor: "all", layout: "side", zoomed: false })).toBe("side");
    expect(followViewKind({ monitor: "all", layout: "side", zoomed: true })).toBe("zoomed");
    expect(chooseFollowIndex({ view: "single", selectedIndex: 1 })).toBe(1);
    expect(
      chooseFollowIndex({
        view: "native",
        selectedIndex: null,
        visibleAreas: [
          { index: 0, visible: 1200 },
          { index: 1, visible: 4800 },
        ],
      }),
    ).toBe(1);
    expect(mostVisibleIndex([{ index: 0, visible: 10 }, { index: 1, visible: 40 }])).toBe(1);
    expect(rectVisibleArea({ x: 0, y: 0, width: 100, height: 100 }, { x: 50, y: 0, width: 100, height: 100 })).toBe(5000);
  });

  it("requires a 1s hover dwell before side-by-side priority moves", () => {
    let state = emptyDwell();
    state = dwellHover(state, 1, 0);
    expect(state.committed).toBeNull();
    state = dwellHover(state, 1, 999);
    expect(state.committed).toBeNull();
    state = dwellHover(state, 1, 1000);
    expect(state.committed).toBe(1);
    state = dwellHover(state, 0, 1100);
    expect(state.committed).toBe(1);
    state = dwellHover(state, 0, 2099);
    expect(state.committed).toBe(1);
    state = dwellHover(state, 0, 2100);
    expect(state.committed).toBe(0);
    state = dwellClick(state, 1, 2200);
    expect(state.committed).toBe(1);
    expect(chooseFollowIndex({ view: "side", selectedIndex: null, dwell: state })).toBe(1);
  });

  it("lets viewer follow and pin override host mouse, and auto keeps host", () => {
    expect(resolvePriorityMonitor({ enabled: true, mode: "auto", hostIndex: 0, followIndex: 1, pinIndex: 1 })).toEqual({
      send: null,
      display: 0,
    });
    expect(resolvePriorityMonitor({ enabled: true, mode: "follow", hostIndex: 0, followIndex: 1, pinIndex: null })).toEqual({
      send: 1,
      display: 1,
    });
    expect(resolvePriorityMonitor({ enabled: true, mode: "pin", hostIndex: 0, followIndex: 1, pinIndex: 0 })).toEqual({
      send: 0,
      display: 0,
    });
    expect(resolvePriorityMonitor({ enabled: false, mode: "follow", hostIndex: 0, followIndex: 1, pinIndex: 1 })).toEqual({
      send: null,
      display: 0,
    });
  });
});
