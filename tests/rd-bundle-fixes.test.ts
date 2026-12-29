import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { mixerDeltaMessages, mixerSliderOnlyChange } from "../client/src/desktopUi.js";
import { DEFAULT_MIXER } from "../client/src/components/AudioMixer.js";
import { queryWebrtcMonitors } from "../server/src/remote/webrtc.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("RD capture, lock, mixer, and mic bundle", () => {
  it("debounces slider-only mixer updates and keeps mic capture off by default", () => {
    expect(DEFAULT_MIXER.captureMic).toBe(false);
    expect(DEFAULT_MIXER.micAgc).toBe(true);
    expect(DEFAULT_MIXER.autoDuck).toBe(true);
    expect(DEFAULT_MIXER.voiceIsolation).toBe(true);
    expect(mixerSliderOnlyChange(DEFAULT_MIXER, { ...DEFAULT_MIXER, micVolume: 90 })).toBe(true);
    expect(mixerSliderOnlyChange(DEFAULT_MIXER, { ...DEFAULT_MIXER, captureMic: true })).toBe(false);
    expect(mixerDeltaMessages(DEFAULT_MIXER, { ...DEFAULT_MIXER, micAgc: false }).map((item) => item.type)).toEqual(["mixer-mic"]);
    expect(mixerDeltaMessages(DEFAULT_MIXER, { ...DEFAULT_MIXER, voiceIsolation: false })[0]).toMatchObject({ type: "mixer-mic", voiceIsolation: false });
  });

  it("queries streamer monitors first and keeps a PowerShell fallback", async () => {
    const webrtc = await readFile(path.join(root, "server/src/remote/webrtc.ts"), "utf8");
    expect(webrtc).toContain("queryStreamerMonitors");
    expect(webrtc).toContain("queryWebrtcMonitors");
    expect(webrtc).toContain("queryRemoteMonitors");
    expect(typeof queryWebrtcMonitors).toBe("function");
    const readme = await readFile(path.join(root, "tools/webrtc/README.md"), "utf8");
    expect(readme).toContain("windowsgui");
  });

  it("resets viewer state on host switch and keeps the loader until the first frame", async () => {
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain("hostEpochRef");
    expect(page).toContain("setMixer(DEFAULT_MIXER)");
    expect(page).toContain("restoreLive(generation, true)");
    expect(page).toContain("rd-mixer-docked");
    expect(page).toContain("rd-status-row");
    expect(page).toContain("if (canvasEl.width !== monitor.width) canvasEl.width = monitor.width");
    expect(page).not.toContain("friend PC");
    const mixer = await readFile(path.join(root, "client/src/components/AudioMixer.tsx"), "utf8");
    expect(mixer).toContain("These sliders adjust app volumes on the remote PC.");
    expect(mixer).toContain("Boost mic (up to 300%) extends the slider range above 100%.");
    expect(mixer).toContain("Auto-duck desktop while speaking");
    expect(mixer).toContain("Voice isolation (fan filter)");
    expect(mixer).not.toContain("friend PC");
    expect(page).not.toContain("Sharp Text");
  });
});
