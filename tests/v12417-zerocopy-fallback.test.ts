import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import { formatLiveStats } from "../client/src/desktopUi.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readText(relative: string): Promise<string> {
  return readFile(path.join(root, relative), "utf8");
}

describe("v1.24.18 zero-copy fallback", () => {
  it("bumps the app and streamer to 1.24.18", async () => {
    expect(APP_VERSION).toBe("1.24.24");
    const version = await readText("streamer/internal/version/version.go");
    expect(version).toContain('Number = "1.24.24"');
  });

  it("keeps Single capture scope and falls back from a zero-copy timeout", async () => {
    const capture = await readText("streamer/internal/capture/dxgi_windows.go");
    const parallel = await readText("streamer/internal/capture/dxgi_parallel_windows.go");
    const encode = await readText("streamer/internal/encode/encode.go");
    expect(capture).toContain('return "capture=dxgi-single"');
    expect(parallel).toContain("readbackTextureLocked");
    const dxgi = await readText("streamer/internal/capture/dxgi_windows.go");
    expect(dxgi).toContain("0x20 | 0x800");
    const session = await readText("streamer/internal/session/session.go");
    expect(session).toContain("snap.Sent > 0");
    expect(encode).toContain("falling back to CPU copy");
    expect(encode).toContain("no output for 2s");
  });

  it("labels the header FPS when more than one tile is live", () => {
    expect(formatLiveStats(42, 1.3, "H.264", { fpsByMonitor: { 0: 30, 1: 42 }, viewerLayout: true })).toContain("main 42 FPS");
    expect(formatLiveStats(42, 1.3, "H.264", { fpsByMonitor: { 0: 30, 1: 42 }, viewerLayout: false })).toContain("m1 42 FPS");
  });
});
