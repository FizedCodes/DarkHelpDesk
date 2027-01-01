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

describe("v1.24.18 hybrid adapter mapping and ProcessOutput fallback", () => {
  it("bumps the app and streamer to 1.24.18", async () => {
    expect(APP_VERSION).toBe("1.24.26");
    const version = await readText("streamer/internal/version/version.go");
    expect(version).toContain('Number = "1.24.26"');
  });

  it("maps each monitor to the DisplayConfig target adapter and logs the choice", async () => {
    const capture = await readText("streamer/internal/capture/dxgi_windows.go");
    const labels = await readText("streamer/internal/capture/labels_windows.go");
    const mapping = await readText("streamer/internal/capture/adapter_map.go");
    expect(labels).toContain("TargetInfo.AdapterID");
    expect(mapping).toContain("func AssignMonitorAdapters");
    expect(mapping).toContain("DisplayConfig target LUID");
    expect(capture).toContain("FormatMonitorAdapterDiag");
    expect(capture).toContain("IDXGIOutput6");
    expect(capture).toContain('return "capture=dxgi-single"');
  });

  it("falls back on ProcessOutput errors and reports the producing encoder", async () => {
    const fallback = await readText("streamer/internal/encode/fallback_policy.go");
    const session = await readText("streamer/internal/session/session.go");
    const hw = await readText("streamer/internal/encode/hw_windows.go");
    expect(fallback).toContain("ImmediateFallbackError");
    expect(fallback).toContain("stepDownUntilOutputLocked");
    expect(session).toContain("got != encode.PendingPath");
    expect(hw).toContain("maxDrain = 1");
  });

  it("keeps the main FPS header from the dual viewer", () => {
    expect(formatLiveStats(42, 1.3, "H.264", { fpsByMonitor: { 0: 30, 1: 42 }, viewerLayout: true })).toContain("main 42 FPS");
  });
});
