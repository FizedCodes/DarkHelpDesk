import { describe, expect, it } from "vitest";
import {
  clampPan,
  clampSplitRatio,
  clampZoom,
  formatZoomLabel,
  resetZoomPan,
  zoomAtPoint,
} from "../client/src/desktopView.js";

describe("Remote Desktop zoom, pan, and split helpers", () => {
  it("clamps zoom to 1x-4x and split ratio to 20%-80%", () => {
    expect(clampZoom(0.2)).toBe(1);
    expect(clampZoom(9)).toBe(4);
    expect(clampSplitRatio(0.05)).toBe(0.2);
    expect(clampSplitRatio(0.95)).toBe(0.8);
    expect(clampSplitRatio(0.5)).toBe(0.5);
  });

  it("anchors wheel zoom around the cursor and clamps pan so the display stays in bounds", () => {
    const zoomed = zoomAtPoint({
      zoom: 1,
      panX: 0,
      panY: 0,
      nextZoom: 2,
      cursorX: 100,
      cursorY: 50,
      viewWidth: 400,
      viewHeight: 200,
    });
    expect(zoomed.zoom).toBe(2);
    expect(zoomed.panX).toBe(-100);
    expect(zoomed.panY).toBe(-50);
    expect(clampPan(40, 20, 2, 400, 200)).toEqual({ panX: 0, panY: 0 });
    expect(clampPan(-900, -500, 2, 400, 200)).toEqual({ panX: -400, panY: -200 });
    expect(resetZoomPan()).toEqual({ zoom: 1, panX: 0, panY: 0 });
    expect(formatZoomLabel(1.84)).toBe("1.8x · Reset");
  });
});
