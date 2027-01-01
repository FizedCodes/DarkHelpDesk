import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion";
import { DEFAULT_MIXER_PREFS, migrateMixerPrefs } from "../client/src/viewerPrefs";
import { formatAudioDiag, readRtcAudioStats } from "../client/src/audioDiag";
import { mixerDeltaMessages } from "../client/src/desktopUi";
import { DEFAULT_MIXER } from "../client/src/components/AudioMixer";

const read = (path: string) => readFileSync(path, "utf8");

describe("v1.24.24 audio safety", () => {
  it("pins 1.24.24 and keeps the mixed mic path as the default", () => {
    expect(APP_VERSION).toBe("1.24.24");
    expect(read("streamer/internal/version/version.go")).toContain('Number = "1.24.24"');
    expect(DEFAULT_MIXER_PREFS.separateMic).toBe(false);
    expect(DEFAULT_MIXER_PREFS.noiseAwareAgc).toBe(false);
    expect(migrateMixerPrefs({}).separateMic).toBe(false);
    expect(migrateMixerPrefs({}).noiseAwareAgc).toBe(false);
    const session = read("streamer/internal/session/session.go");
    expect(session).toContain("if snap.SeparateMic {");
    expect(session).toContain("chunks := readAudioChunks");
    expect(session).toContain("split := readSplitChunks");
    const pump = session.slice(session.indexOf("func (s *Server) pumpAudio"), session.indexOf("func prepareMicPCM"));
    const mixedAt = pump.indexOf("chunks := readAudioChunks");
    const splitAt = pump.indexOf("split := readSplitChunks");
    expect(splitAt).toBeGreaterThan(0);
    expect(mixedAt).toBeGreaterThan(splitAt);
    expect(pump).not.toContain("chunks := readAudioChunks(s.audio, snap.CaptureMic, snap.MicDevice, snap.MicVolume, snap.Master, snap.Muted)\n\t\t\tdesktopPeak");
    expect(read("client/src/components/AudioMixer.tsx")).toContain("Separate mic stream (beta)");
    expect(read("streamer/internal/audio/voice.go")).toContain("if p.noiseAware {");
  });

  it("asks the streamer for a separate mic stream only when the beta toggle is on", () => {
    const messages = mixerDeltaMessages(DEFAULT_MIXER, { ...DEFAULT_MIXER, separateMic: true });
    expect(messages[0]).toMatchObject({ type: "mixer-mic", separateMic: true, noiseAwareAgc: false });
  });

  it("formats viewer audio diagnostics and treats missing RTP audio as none", () => {
    const stats = {
      forEach(callback: (row: Record<string, unknown>) => void) {
        callback({ type: "inbound-rtp", kind: "video", packetsReceived: 9 });
      },
    } as unknown as RTCStatsReport;
    expect(readRtcAudioStats(stats)).toEqual([]);
    expect(formatAudioDiag({
      at: 1,
      rtcTracks: [],
      rtcAudio: "none",
      desktopPackets: 4,
      micPackets: 0,
      path: "mixed",
    })).toContain("rtc audio none");
    expect(read("client/src/webrtcSession.ts")).toContain("Date.now() - audioDiagAt >= 2000");
    expect(read("client/src/pages/DesktopPage.tsx")).toContain("data-audio-diag");
    expect(read("server/src/remote/webrtc-bridge.ts")).toContain("[audio] session=");
    expect(read("streamer/internal/session/writer.go")).toContain("w.mic <- pkt");
  });
});
