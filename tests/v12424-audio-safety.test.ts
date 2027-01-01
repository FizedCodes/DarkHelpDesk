import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion";
import { DEFAULT_MIXER_PREFS, migrateMixerPrefs } from "../client/src/viewerPrefs";
import { formatAudioDiag, readRtcAudioStats } from "../client/src/audioDiag";
import { mixerDeltaMessages } from "../client/src/desktopUi";
import { DEFAULT_MIXER } from "../client/src/components/AudioMixer";

const read = (path: string) => readFileSync(path, "utf8");

describe("v1.24.28 audio safety", () => {
  it("pins 1.24.28 and keeps the mixed mic path as the default", () => {
    expect(APP_VERSION).toBe("1.24.28");
    expect(read("streamer/internal/version/version.go")).toContain('Number = "1.24.28"');
    expect(DEFAULT_MIXER_PREFS.separateMic).toBe(false);
    expect(DEFAULT_MIXER_PREFS.noiseAwareAgc).toBe(false);
    expect(migrateMixerPrefs({}).separateMic).toBe(false);
    expect(migrateMixerPrefs({}).noiseAwareAgc).toBe(false);
    const session = read("streamer/internal/session/session.go");
    const pump = session.slice(session.indexOf("func (s *Server) pumpAudio"), session.indexOf("func prepareMicPCM"));
    expect(pump).toContain("chunks := readAudioChunks");
    expect(pump).not.toContain("readSplitChunks");
    expect(read("client/src/components/AudioMixer.tsx")).not.toContain("Separate mic stream (beta)");
    expect(read("client/src/components/AudioMixer.tsx")).toContain(">Room<");
    expect(migrateMixerPrefs({ roomBoost: true, separateMic: true, noiseAwareAgc: true }).roomBoost).toBe(false);
  });

  it("keeps the mixed path even if a saved separate-mic flag is set", () => {
    const messages = mixerDeltaMessages(DEFAULT_MIXER, { ...DEFAULT_MIXER, micVolume: 90 });
    expect(messages[0]).toMatchObject({ type: "mixer-mic", separateMic: false, noiseAwareAgc: false });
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
