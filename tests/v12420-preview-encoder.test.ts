import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import { monitorStatRow, sortMonitorsByPhysical, streamerMonitorIndex } from "../client/src/monitorLayout.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("v1.24.20 preview encoding and hybrid encoder LUID", () => {
  it("bumps the app and streamer to 1.24.20", async () => {
    expect(APP_VERSION).toBe("1.24.20");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    expect(version).toContain('Number = "1.24.20"');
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
});
