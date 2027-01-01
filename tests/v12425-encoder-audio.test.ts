import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion";
import { ROOM_LISTEN } from "../client/src/roomListen";

const read = (path: string) => readFileSync(path, "utf8");

describe("v1.24.32 encoder blacklist and room listen", () => {
  it("pins 1.24.32 and exposes the blacklist reset", () => {
    expect(APP_VERSION).toBe("1.24.32");
    expect(read("client/src/pages/DesktopPage.tsx")).toContain("Reset encoder blacklist");
    expect(read("server/src/remote/routes.ts")).toContain("/encoder-blacklist/reset");
    expect(read("streamer/internal/encode/blacklist.go")).toContain("blacklistSchema = 2");
    expect(read("streamer/internal/encode/fallback_policy.go")).toContain("RememberCrossAdapter");
  });

  it("caps Room attenuation and keeps Voice as the default listen mode", () => {
    expect(ROOM_LISTEN.maxAttenuationDb).toBe(11);
    expect(ROOM_LISTEN.highpassHz).toBe(120);
    expect(ROOM_LISTEN.lowpassHz).toBe(8000);
    expect(read("client/src/roomListen.ts")).toContain("maxAttenuationDb: 11");
    expect(read("client/src/viewerPrefs.ts")).toContain('listenMode: "voice"');
  });
});
