import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion";
import { formatLiveStats, formatMonitorTileLabel } from "../client/src/desktopUi";

const read = (path: string) => readFileSync(path, "utf8");

describe("v1.24.26 bitrate floors, desktop mute, and mic ack", () => {
  it("pins 1.24.26 and keeps the quality 6 floor", () => {
    expect(APP_VERSION).toBe("1.24.26");
    expect(read("streamer/internal/version/version.go")).toContain('Number = "1.24.26"');
    expect(read("streamer/internal/encode/nv12.go")).toContain("3_000_000");
    expect(read("streamer/internal/encode/nv12.go")).toContain("BackgroundBitrateFloor");
    expect(read("streamer/internal/session/congestion.go")).toContain("bitrateRecoverStep  = 0.12");
  });

  it("shows target bitrate and ABR state", () => {
    const line = formatLiveStats(16, 1.1, "H.264", { targetKbps: 6000, abrState: "recovering", bitrateScale: 0.62 });
    expect(line).toContain("target 6.0 Mbps");
    expect(line).toContain("ABR recovering 0.62");
    expect(formatMonitorTileLabel({ index: 0, fps: 16, bitrateKbps: 768, targetKbps: 6000 })).toContain("target 6000 kbps");
  });

  it("mutes desktop audio on the streamer and resends mic state after the data channel opens", () => {
    const page = read("client/src/pages/DesktopPage.tsx");
    const session = read("client/src/webrtcSession.ts");
    expect(page).toContain('handle.send({ type: "mixer-master", master: restore.master, muted: restore.muted })');
    expect(page).toContain("onControlOpen");
    expect(page).toContain("payloadMixer.micAck");
    expect(page).toContain("pressed={!mixer.muted}");
    expect(session).toContain("Desktop mute is streamer-side");
    expect(read("streamer/internal/session/session.go")).toContain("writeMixerAck");
    expect(read("streamer/internal/audio/pcm.go")).toContain("ApplyDesktopGain");
  });
});
