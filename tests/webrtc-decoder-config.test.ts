import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  codecFromSps,
  h264ChunkData,
  h264DecoderConfigCandidates,
  selectH264DecoderConfig,
} from "../client/src/webrtcVideo.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SPS = [0x67, 0x42, 0xe0, 0x29, 0xda, 0x01, 0x40];
const PPS = [0x68, 0xce, 0x3c, 0x80];
const IDR = [0x65, 0x88, 0x84, 0x21];

function annexB4(...nals: number[][]): Uint8Array {
  const bytes: number[] = [];
  for (const nal of nals) bytes.push(0, 0, 0, 1, ...nal);
  return new Uint8Array(bytes);
}

describe("H.264 decoder config selection", () => {
  it("prefers direct Annex-B without description before AVCC candidates", async () => {
    const stream = annexB4(SPS, PPS, IDR);
    expect(codecFromSps(stream)).toBe("avc1.42E029");
    const candidates = h264DecoderConfigCandidates(stream);
    expect(candidates[0]).toMatchObject({
      mode: "annexb",
      config: { codec: "avc1.42E029", hardwareAcceleration: "no-preference", optimizeForLatency: true },
    });
    expect(candidates[0]?.config.description).toBeUndefined();
    expect(candidates[1]?.config.hardwareAcceleration).toBe("prefer-software");
    expect(candidates[1]?.config.description).toBeUndefined();
    expect(candidates[2]?.mode).toBe("avcc");
    expect(candidates[2]?.config.description).toBeTruthy();
    expect(candidates.some((item) => item.config.codec === "avc1.42e028")).toBe(true);
    expect(candidates.some((item) => item.config.codec === "avc1.4d4028")).toBe(true);
    expect(candidates.every((item) => item.config.hardwareAcceleration !== "prefer-hardware")).toBe(true);

    const seen: string[] = [];
    const selected = await selectH264DecoderConfig(stream, async (config) => {
      seen.push(`${config.codec}|${config.hardwareAcceleration}|${config.description ? "avcc" : "annexb"}`);
      return { supported: !config.description && config.hardwareAcceleration === "no-preference" };
    });
    expect(selected?.mode).toBe("annexb");
    expect(selected?.config.description).toBeUndefined();
    expect(seen[0]).toBe("avc1.42E029|no-preference|annexb");
    expect(h264ChunkData("annexb", stream)).toBe(stream);
    expect(h264ChunkData("avcc", stream).byteLength).toBeGreaterThan(4);
  });

  it("falls through to AVCC and returns null when every candidate is unsupported", async () => {
    const stream = annexB4(SPS, PPS, IDR);
    const avcc = await selectH264DecoderConfig(stream, async (config) => ({
      supported: Boolean(config.description) && config.hardwareAcceleration === "prefer-software",
    }));
    expect(avcc?.mode).toBe("avcc");
    expect(avcc?.config.hardwareAcceleration).toBe("prefer-software");

    const none = await selectH264DecoderConfig(stream, async () => ({ supported: false }));
    expect(none).toBeNull();

    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    expect(session).toContain("selectH264DecoderConfig");
    expect(session).toContain("configCache");
    expect(session).toContain("h264ChunkData(state.decoderMode, frame.annexB)");
    expect(session).toContain("fallbackUnsupported");
    expect(session).toContain("Unsupported configuration for");
    expect(session).not.toContain('hardwareAcceleration: "prefer-hardware"');
  });
});
