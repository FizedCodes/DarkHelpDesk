import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import { formatLiveStats, viewerProblemPills } from "../client/src/desktopUi.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("v1.24.4 idle watchdog, blacklist, and verdict", () => {
  it("shows idle instead of slowed by our streamer", () => {
    const line = formatLiveStats(2, 0.2, "H.264", { viewerLayout: true, slowBy: "idle" });
    expect(line).not.toContain("slowed by our streamer");
    expect(line).not.toContain("idle");
    expect(viewerProblemPills({ slowBy: "idle" })).toEqual([]);
    expect(line).not.toContain("slowed by idle");
  });

  it("bumps the app and streamer to 1.24.4", async () => {
    expect(APP_VERSION).toBe("1.24.42");
    const version = await readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    expect(version).toContain('Number = "1.24.42"');
  });
});
