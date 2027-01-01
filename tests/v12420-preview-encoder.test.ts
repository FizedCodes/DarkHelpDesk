import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import { monitorStatRow, routeMonitorIdentity, sortMonitorsByPhysical, streamerMonitorIndex } from "../client/src/monitorLayout.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("v1.24.32 preview encoding and hybrid encoder LUID", () => {
  it("bumps the app and streamer to 1.24.32", async () => {
    expect(APP_VERSION).toBe("1.24.32");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    expect(version).toContain('Number = "1.24.32"');
  });

  it("keys tile stats by capture order when physical order disagrees", () => {
    const streamerOrder = [
      { id: "monitor-1", x: 0, y: 0 },
      { id: "monitor-2", x: -1920, y: 0 },
    ];
    const tiles = sortMonitorsByPhysical(streamerOrder);
    expect(tiles[0]?.id).toBe("monitor-2");
    expect(streamerMonitorIndex(streamerOrder, "monitor-2")).toBe(1);
    const stats = {
      "0": { encoder: "QSV" },
      "1": { encoder: "NVENC" },
      "monitor-1": { encoder: "QSV" },
      "monitor-2": { encoder: "NVENC" },
    };
    expect(monitorStatRow(stats, "monitor-2", streamerMonitorIndex(streamerOrder, "monitor-2"))?.encoder).toBe("NVENC");
    expect(monitorStatRow(stats, tiles[0]!.id, 0)?.encoder).toBe("NVENC");
  });

  it("keeps pin, cap, stats, and track on the same monitor id when enumeration order swaps", () => {
    const orders = [
      [
        { id: "monitor-1", name: "\\\\.\\DISPLAY1", x: 0 },
        { id: "monitor-2", name: "\\\\.\\DISPLAY4", x: -1920 },
      ],
      [
        { id: "monitor-1", name: "\\\\.\\DISPLAY4", x: -1920 },
        { id: "monitor-2", name: "\\\\.\\DISPLAY1", x: 0 },
      ],
    ];
    for (const streamerOrder of orders) {
      const pinned = streamerOrder.find((row) => row.name === "\\\\.\\DISPLAY4");
      const laptop = streamerOrder.find((row) => row.name === "\\\\.\\DISPLAY1");
      expect(pinned && laptop).toBeTruthy();
      const tiles = sortMonitorsByPhysical(streamerOrder);
      expect(tiles[0]?.name).toBe("\\\\.\\DISPLAY4");
      const route = routeMonitorIdentity(streamerOrder, pinned!.id);
      expect(route?.captureIndex).toBe(streamerMonitorIndex(streamerOrder, pinned!.id));
      expect(route?.tileId).toBe(pinned!.id);
      expect(route?.trackMonitorId).toBe(pinned!.id);
      expect(streamerOrder[route!.captureIndex]?.name).toBe("\\\\.\\DISPLAY4");
      if (streamerOrder[0]?.name === "\\\\.\\DISPLAY1") expect(route?.captureIndex).toBe(1);
      else expect(route?.captureIndex).toBe(0);
      const laptopRoute = routeMonitorIdentity(streamerOrder, laptop!.id);
      expect(laptopRoute?.trackMonitorId).toBe(laptop!.id);
      expect(laptopRoute?.captureIndex).not.toBe(route?.captureIndex);
      const caps = {
        [pinned!.id]: 60,
        [String(route!.captureIndex)]: 60,
        [laptop!.id]: 10,
        [String(laptopRoute!.captureIndex)]: 10,
      };
      expect(monitorStatRow(caps, pinned!.id, route!.captureIndex)).toBe(60);
      expect(monitorStatRow(caps, laptop!.id, laptopRoute!.captureIndex)).toBe(10);
      const stats = {
        [pinned!.id]: { encoder: "NVENC", fps: 60 },
        [laptop!.id]: { encoder: "QSV", fps: 10 },
      };
      expect(monitorStatRow(stats, tiles.find((tile) => tile.name === "\\\\.\\DISPLAY4")!.id, route!.captureIndex)?.encoder).toBe("NVENC");
      expect(monitorStatRow(stats, tiles.find((tile) => tile.name === "\\\\.\\DISPLAY1")!.id, laptopRoute!.captureIndex)?.encoder).toBe("QSV");
    }
  });
});
