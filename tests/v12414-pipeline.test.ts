import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import { viewerProblemPills } from "../client/src/desktopUi.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readText(relative: string): Promise<string> {
  return readFile(path.join(root, relative), "utf8");
}

describe("v1.24.18 streamer pipeline and layout refit", () => {
  it("bumps the app and streamer to 1.24.18", async () => {
    expect(APP_VERSION).toBe("1.24.20");
    const version = await readText("streamer/internal/version/version.go");
    expect(version).toContain('Number = "1.24.20"');
  });

  it("applies quality without resetting encoders and answers ping immediately", async () => {
    const session = await readText("streamer/internal/session/session.go");
    expect(session).toContain("quality slider=%d apply on next frame without encoder reset");
    expect(session).toContain('writer.writeJSONNow(protocol.Message{Type: "pong", CapturePath: s.CapturePath()})');
    expect(session).toContain("Do not set forceKeys unless the encoder is");
  });

  it("labels pipeline delay when stream RTT is high and network RTT is fine", () => {
    const pills = viewerProblemPills({ slowBy: "pipeline", networkRttMs: 33, streamRttMs: 500 });
    expect(pills[0]?.label).toBe("Slowed by streamer/pipeline delay");
    expect(viewerProblemPills({ slowBy: "their network", networkRttMs: 40, streamRttMs: 500 })[0]?.label).toBe(
      "Slowed by streamer/pipeline delay",
    );
  });

  it("re-measures the stage after Single and Dual switches", async () => {
    const page = await readText("client/src/pages/DesktopPage.tsx");
    expect(page).toContain("monitor, layout, theaterLayout, theaterPlayer");
    expect(page).not.toContain('!mobile && !theaterLayout ? "flex-1"');
  });
});
