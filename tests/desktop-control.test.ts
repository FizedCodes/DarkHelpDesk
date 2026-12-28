import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  canvasContentBox,
  createViewOnlyGate,
  mapPointerToDesktop,
  virtualDesktopBounds,
} from "../client/src/desktopUi.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const monitors = [
  { id: "monitor-1", x: 0, y: 0, width: 1920, height: 1080 },
  { id: "monitor-2", x: 1920, y: -120, width: 1920, height: 1080 },
];

describe("WebRTC control coordinates and live view-only", () => {
  it("maps a side-by-side tile click onto that monitor, including negative origins", () => {
    const point = mapPointerToDesktop({
      clientX: 146,
      clientY: 74,
      rect: { left: 50, top: 20, width: 192, height: 108 },
      sourceWidth: 1920,
      sourceHeight: 1080,
      fit: "cover",
      monitors,
      activeMonitor: "all",
      tileMonitor: monitors[1],
    });
    expect(point).toEqual({ x: 2880, y: 420 });
  });

  it("maps the native All canvas onto the virtual desktop bounds", () => {
    expect(virtualDesktopBounds(monitors)).toEqual({ minX: 0, minY: -120, width: 3840, height: 1200 });
    const point = mapPointerToDesktop({
      clientX: 960,
      clientY: 300,
      rect: { left: 0, top: 0, width: 1920, height: 600 },
      sourceWidth: 1920,
      sourceHeight: 600,
      fit: "contain-top",
      monitors,
      activeMonitor: "all",
    });
    expect(point).toEqual({ x: 1920, y: 480 });
  });

  it("maps a native single-monitor canvas using that monitor origin", () => {
    const point = mapPointerToDesktop({
      clientX: 100,
      clientY: 50,
      rect: { left: 0, top: 0, width: 200, height: 100 },
      sourceWidth: 1920,
      sourceHeight: 1080,
      fit: "contain-top",
      monitors,
      activeMonitor: "monitor-2",
    });
    expect(point).toEqual({ x: 2880, y: 420 });
  });

  it("accounts for contain letterboxing and ignores clicks in the bars", () => {
    const box = canvasContentBox({ left: 0, top: 0, width: 400, height: 400 }, 200, 100, "contain-top");
    expect(box).toEqual({ left: 0, top: 0, width: 400, height: 200 });
    expect(
      mapPointerToDesktop({
        clientX: 200,
        clientY: 300,
        rect: { left: 0, top: 0, width: 400, height: 400 },
        sourceWidth: 200,
        sourceHeight: 100,
        fit: "contain-top",
        monitors: [{ id: "monitor-1", x: 0, y: 0, width: 200, height: 100 }],
        activeMonitor: "monitor-1",
      }),
    ).toBeNull();
  });

  it("lets setViewOnly enable control after a view-only start", () => {
    const gate = createViewOnlyGate(true);
    expect(gate.allowsInput()).toBe(false);
    gate.setViewOnly(false);
    expect(gate.allowsInput()).toBe(true);
    gate.setViewOnly(true);
    expect(gate.allowsInput()).toBe(false);
  });

  it("wires live setViewOnly, tile canvases, and DesktopPage control updates", async () => {
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(session).toContain("setViewOnly:");
    expect(session).toContain("createViewOnlyGate");
    expect(session).toContain("mapPointerToDesktop");
    expect(session).toContain('type: "wheel"');
    expect(session).toContain("contextmenu");
    expect(session).toContain("keydown");
    expect(page).toContain("webrtcRef.current?.setViewOnly(viewOnly)");
    expect(page).toContain("data-monitor-id={monitor.id}");
    expect(page).toContain("stage: stageRef.current");
  });
});
