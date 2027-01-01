import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";
import { DEFAULT_MIXER } from "../client/src/components/AudioMixer.js";
import { ROOM_BOOST } from "../client/src/roomBoost.js";
import {
  applyMixerPrefs,
  DEFAULT_MIXER_PREFS,
  migrateMixerPrefs,
} from "../client/src/viewerPrefs.js";
import {
  bindingFromKeyboard,
  bindingFromMouse,
  DEFAULT_ZOOM_BINDINGS,
  zoomActionForKeyboard,
  zoomActionForMouse,
  zoomBindingLabel,
  zoomBindingUsesMouseButton,
} from "../client/src/viewerLocalPrefs.js";
import { mixerPrefsSchema } from "../server/src/viewerPrefs.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("v1.24.34 encoder fallback, mixer persistence, and zoom bindings", () => {
  it("bumps the app and streamer to 1.24.34", async () => {
    expect(APP_VERSION).toBe("1.24.42");
    const version = await fs.readFile(path.join(root, "streamer/internal/version/version.go"), "utf8");
    expect(version).toContain('Number = "1.24.42"');
  });

  it("keeps QSV timeouts off NVENC and falls back to other-adapter NVENC before software", async () => {
    const hw = await fs.readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    const zero = await fs.readFile(path.join(root, "streamer/internal/encode/zerocopy_windows.go"), "utf8");
    const ladder = await fs.readFile(path.join(root, "streamer/internal/encode/fallback_policy.go"), "utf8");
    expect(hw).toContain("NVENC keeps the previous order");
    expect(hw).toContain("if e.async && e.qsvMatched()");
    expect(hw).toContain("wait := 3 * time.Second");
    expect(zero).toContain("e.async && e.qsvMatched() && e.needInputCount == 0");
    expect(ladder).toContain("matched hardware -> other-adapter NVENC");
    expect(ladder).toContain("openOtherHardwareLocked");
    const css = await fs.readFile(path.join(root, "client/src/index.css"), "utf8");
    expect(css).toContain("overflow-wrap: anywhere");
  });

  it("migrates saved mixer values and defaults only a host with no saved isolation choice to Light", () => {
    expect(DEFAULT_MIXER.voiceIsolationMode).toBe("light");
    expect(DEFAULT_MIXER_PREFS.voiceIsolationMode).toBe("light");
    const migrated = migrateMixerPrefs({
      master: 30,
      micVolume: 30,
      muted: true,
      captureMic: false,
      micBoost: true,
      micAgc: false,
      autoDuck: false,
      voiceIsolation: true,
      voiceIsolationMode: "strong",
      micDevice: "mic-2",
      outputDevice: "out-2",
      roomBoost: true,
    });
    expect(migrated.master).toBe(30);
    expect(migrated.micVolume).toBe(30);
    expect(migrated.muted).toBe(true);
    expect(migrated.captureMic).toBe(false);
    expect(migrated.micBoost).toBe(true);
    expect(migrated.voiceIsolationMode).toBe("strong");
    expect(migrated.roomBoost).toBe(false);
    expect(migrated.listenMode).toBe("voice");
    expect(migrated.micDevice).toBe("mic-2");
    expect(migrateMixerPrefs({ master: 30 }).voiceIsolationMode).toBe("light");
    expect(applyMixerPrefs(DEFAULT_MIXER, { master: 30, micVolume: 30 }).master).toBe(30);
    const parsed = mixerPrefsSchema.parse({ master: 30, micVolume: 30, voiceIsolationMode: "strong" });
    expect(parsed.master).toBe(30);
    expect(parsed.voiceIsolationMode).toBe("strong");
    expect(mixerPrefsSchema.parse({}).voiceIsolationMode).toBe("light");
  });

  it("binds zoom in, zoom out, and reset, and ignores them while control mode is on", () => {
    const mouse4 = bindingFromMouse({ button: 3, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false });
    const pageUp = bindingFromKeyboard({ key: "PageUp", ctrlKey: false, altKey: false, shiftKey: false, metaKey: false });
    expect(mouse4).not.toBeNull();
    expect(pageUp).not.toBeNull();
    const bindings = {
      in: mouse4!,
      out: pageUp!,
      reset: DEFAULT_ZOOM_BINDINGS.reset,
      mode: null,
    };
    expect(zoomBindingLabel(bindings.in)).toBe("Mouse 4");
    expect(zoomBindingUsesMouseButton(bindings, 3)).toBe(true);
    expect(zoomActionForMouse({ button: 3, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }, bindings, false)).toBe("in");
    expect(zoomActionForKeyboard({ key: "PageUp", ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }, bindings, false)).toBe("out");
    expect(zoomActionForKeyboard({ key: "=", ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }, DEFAULT_ZOOM_BINDINGS, false)).toBe("in");
    expect(zoomActionForMouse({ button: 3, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }, bindings, true)).toBeNull();
    expect(zoomActionForKeyboard({ key: "PageUp", ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }, bindings, true)).toBeNull();
    expect(ROOM_BOOST.speechHz[0]).toBeGreaterThanOrEqual(300);
    expect(ROOM_BOOST.speechHz[2]).toBeLessThanOrEqual(4000);
    expect(ROOM_BOOST.makeup).toBeGreaterThan(1);
  });
});
