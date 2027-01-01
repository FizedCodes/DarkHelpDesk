import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import { formatMonitorTileLabel } from "../client/src/desktopUi.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readText(relative: string): Promise<string> {
  return readFile(path.join(root, relative), "utf8");
}

describe("v1.24.18 single capture and matched zero-copy", () => {
  it("bumps the app and streamer to 1.24.18", async () => {
    expect(APP_VERSION).toBe("1.24.21");
    const version = await readText("streamer/internal/version/version.go");
    expect(version).toContain('Number = "1.24.21"');
  });

  it("applies the Single toggle to capture scope and republishes the path", async () => {
    const session = await readText("streamer/internal/session/session.go");
    const capture = await readText("streamer/internal/capture/dxgi_windows.go");
    const parallel = await readText("streamer/internal/capture/dxgi_parallel_windows.go");
    expect(session).toContain("scope.SetCaptureScope(msg.Monitor)");
    expect(session).toContain("CapturePath: s.CapturePath()");
    expect(capture).toContain('return "capture=dxgi-single"');
    expect(parallel).toContain("if c.outputs[i].paused");
  });

  it("captures each display on the adapter Windows says owns it", async () => {
    const capture = await readText("streamer/internal/capture/dxgi_windows.go");
    const labels = await readText("streamer/internal/capture/labels_windows.go");
    expect(labels).toContain("func outputOwnerLUIDs");
    expect(labels).toContain("TargetInfo.AdapterID");
    expect(capture).toContain("AssignMonitorAdapters");
    expect(capture).toContain("IDXGIOutput6");
    expect(capture).toContain("findOutputOnAdapter");
  });

  it("shows the CPU-copy reason on a hardware tile", () => {
    expect(formatMonitorTileLabel({
      index: 1,
      fps: 15,
      encoder: "NVENC",
      convertPath: "CPU",
      fallbackReason: "GPU texture missing",
      adapter: "NVIDIA",
    })).toContain("NVENC · CPU · NVIDIA · GPU texture missing");
  });
});
