import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { mapPointerToDesktop } from "../client/src/desktopUi.js";
import { MediaKind } from "../client/src/webrtcTransport.js";
import { mediaDecodeTarget, parseH264Frame, unwrapMonitorMedia } from "../client/src/webrtcVideo.js";
import { isH264Keyframe, unwrapMonitorPayload } from "../server/src/remote/webrtc-backpressure.js";
import { PacketType } from "../server/src/remote/webrtc-protocol.js";
import { MediaKind as ServerMediaKind } from "../server/src/remote/webrtc-transport.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("independent per-monitor Remote Desktop streams", () => {
  it("tags and unwraps per-monitor H.264 packets while keeping single-monitor frames compatible", () => {
    expect(PacketType.videoMonitor).toBe(7);
    expect(PacketType.jpegMonitor).toBe(8);
    expect(MediaKind.videoH264Monitor).toBe(7);
    expect(ServerMediaKind.jpegMonitor).toBe(8);
    const framed = Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0, 9, 0, 0, 0, 1, 0x65);
    const tagged = new Uint8Array(1 + framed.byteLength);
    tagged[0] = 1;
    tagged.set(framed, 1);
    const media = unwrapMonitorMedia(MediaKind.videoH264Monitor, tagged);
    expect(media.monitorIndex).toBe(1);
    expect(media.tagged).toBe(true);
    expect(parseH264Frame(media.payload)?.keyframe).toBe(true);
    expect(unwrapMonitorMedia(MediaKind.videoH264, framed)).toEqual({ monitorIndex: 0, payload: framed, tagged: false });
    expect(mediaDecodeTarget(MediaKind.videoH264Monitor)).toBe("h264");
    expect(mediaDecodeTarget(MediaKind.jpegMonitor)).toBe("jpeg");
    expect(isH264Keyframe(MediaKind.videoH264Monitor, tagged)).toBe(true);
    expect(Array.from(unwrapMonitorPayload(MediaKind.videoH264Monitor, tagged))).toEqual(Array.from(framed));
  });

  it("maps pointer coordinates on an independent monitor tile", () => {
    const monitors = [
      { id: "monitor-1", name: "Left", x: 0, y: 0, width: 1920, height: 1080, primary: true },
      { id: "monitor-2", name: "Right", x: 1920, y: 0, width: 1920, height: 1080, primary: false },
    ];
    const point = mapPointerToDesktop({
      clientX: 960,
      clientY: 540,
      rect: { left: 0, top: 0, width: 1920, height: 1080 },
      sourceWidth: 1920,
      sourceHeight: 1080,
      fit: "cover",
      monitors,
      activeMonitor: "all",
      tileMonitor: monitors[1],
    });
    expect(point).toEqual({ x: 2880, y: 540 });
  });

  it("removes Sharp Text, constrains the viewer height, and keeps StageLoader outside the canvas", async () => {
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    const css = await readFile(path.join(root, "client/src/index.css"), "utf8");
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    expect(page).not.toContain("Sharp Text");
    expect(page).not.toContain("sharpText");
    expect(page).toContain("desktop-page-scroll");
    expect(page).toContain("desktop-stage-fit-window");
    expect(page).toContain("desktop-stage");
    const loaderAt = page.indexOf("desktop-stage-loader");
    const stageAt = page.indexOf("ref={stageRef}");
    expect(loaderAt).toBeGreaterThan(0);
    expect(stageAt).toBeGreaterThan(loaderAt);
    expect(page.slice(stageAt, stageAt + 800)).not.toContain("StageLoader");
    expect(css).toContain(".desktop-stage-loader");
    expect(css).not.toMatch(/\.desktop-stage-loader \{[^}]*position: absolute;/s);
    expect(session).toContain("monitorDecoders");
    expect(session).toContain("canvasForMonitor");
    expect(session).toContain('data-monitor-id="${id}"');
    expect(page).toContain("showNativeTiles");
    expect(page).toContain('data-monitor-id={monitor.id}');
    expect(page).toContain('onZoomChange={() => webrtcRef.current?.send({ type: "keyframe" })}');
    expect(page).not.toContain("friend PC");
  });
});
