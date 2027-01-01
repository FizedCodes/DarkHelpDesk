import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  clientLocalGain,
  createDesktopAudioPlayer,
  formatDesktopAudioDiagnostics,
  noteDesktopAudioPacket,
  pcmPeakPercent,
  readDesktopAudioDiagnostics,
  resetDesktopAudioDiagnostics,
  setDesktopAudioContextState,
  setDesktopAudioPlayerMode,
  shouldPreferBufferAudioPlayer,
  type PcmPacket,
} from "../client/src/webrtcAudio.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function packet(peak: number): PcmPacket {
  return { sampleRate: 48000, channels: 2, samples: Int16Array.from([peak, -peak, 0, 12]) };
}

afterEach(() => {
  resetDesktopAudioDiagnostics();
});

describe("iOS Safari audio player, gain, and diagnostics", () => {
  it("prefers the buffer player on iPhone, iPadOS, and WebKit Safari", () => {
    expect(
      shouldPreferBufferAudioPlayer(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
        5,
        "iPhone",
      ),
    ).toBe(true);
    expect(
      shouldPreferBufferAudioPlayer(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
        5,
        "MacIntel",
      ),
    ).toBe(true);
    expect(
      shouldPreferBufferAudioPlayer(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15",
        0,
        "MacIntel",
      ),
    ).toBe(true);
    expect(
      shouldPreferBufferAudioPlayer(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        0,
        "Win32",
      ),
    ).toBe(false);
    expect(
      shouldPreferBufferAudioPlayer(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        0,
        "MacIntel",
      ),
    ).toBe(false);
  });

  it("keeps the client GainNode at unity unless the local Mute toggle is on", () => {
    expect(clientLocalGain(false)).toBe(1);
    expect(clientLocalGain(true)).toBe(0);
  });

  it("tracks packet rate, PCM peak, context state, and player mode", () => {
    expect(pcmPeakPercent(packet(0))).toBe(0);
    expect(pcmPeakPercent(packet(16384))).toBe(50);
    expect(pcmPeakPercent(packet(32767))).toBe(100);

    setDesktopAudioContextState("running");
    setDesktopAudioPlayerMode("Buffer");
    noteDesktopAudioPacket(packet(11141), 1_000);
    noteDesktopAudioPacket(packet(11141), 1_200);
    const live = readDesktopAudioDiagnostics(1_200);
    expect(live.packetsPerSec).toBe(2);
    expect(live.peakLevel).toBe(34);
    expect(live.playerMode).toBe("Buffer");
    expect(formatDesktopAudioDiagnostics(live)).toBe("Audio: running · Buffer · 2 pkt/s · Peak 34%");

    const idle = readDesktopAudioDiagnostics(3_000);
    expect(idle.packetsPerSec).toBe(0);
    expect(formatDesktopAudioDiagnostics(idle)).toBe("No audio packets from host");
  });

  it("stays on the buffer player when iOS Safari should skip AudioWorklet", async () => {
    const audio = await readFile(path.join(root, "client/src/webrtcAudio.ts"), "utf8");
    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    const mixer = await readFile(path.join(root, "client/src/components/AudioMixer.tsx"), "utf8");
    const desktopAudio = await readFile(path.join(root, "client/src/desktopAudio.ts"), "utf8");
    expect(audio).toContain("shouldPreferBufferAudioPlayer");
    expect(audio).toContain("if (shouldPreferBufferAudioPlayer())");
    expect(session).toContain("if (!shouldPreferBufferAudioPlayer())");
    expect(session).toContain("clientLocalGain(localMuted)");
    expect(session).not.toContain("volume / 100");
    expect(session).toContain("noteDesktopAudioPacket");
    expect(mixer).toContain("formatDesktopAudioDiagnostics");
    expect(mixer).toContain("createPortal");
    expect(audio).toContain("No audio packets from host");
    expect(desktopAudio).toContain('session.type = "playback"');
    expect(desktopAudio).toContain("interrupted");
    expect(typeof createDesktopAudioPlayer).toBe("function");
  });
});
