import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  annexBHasIdrSpsPps,
  annexBToAvcc,
  avcDecoderDescription,
  avcDescriptionKey,
  codecFromSps,
  h264DecodeFailureCount,
  shouldReuseH264Decoder,
  splitAnnexB,
} from "../client/src/webrtcVideo.js";
import { webrtcUnlockBinaryScript } from "../server/src/remote/webrtc.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const SPS = [0x67, 0x42, 0xe0, 0x1f, 0xda, 0x01, 0x40];
const PPS = [0x68, 0xce, 0x3c, 0x80];
const IDR = [0x65, 0x88, 0x84, 0x21];
const SPS_1080 = [0x67, 0x42, 0xe0, 0x28, 0xda, 0x01, 0x40];
const SPS_540 = [0x67, 0x42, 0xe0, 0x28, 0xda, 0x02, 0x80];

function annexB4(...nals: number[][]): Uint8Array {
  const bytes: number[] = [];
  for (const nal of nals) bytes.push(0, 0, 0, 1, ...nal);
  return new Uint8Array(bytes);
}

function annexB3(...nals: number[][]): Uint8Array {
  const bytes: number[] = [];
  for (const nal of nals) bytes.push(0, 0, 1, ...nal);
  return new Uint8Array(bytes);
}

describe("4-byte Annex-B start codes, decoder reuse, and streamer overwrite", () => {
  it("splits 4-byte 00 00 00 01 SPS/PPS/IDR without trailing 0x00 bytes", () => {
    const stream = annexB4(SPS, PPS, IDR);
    const nals = splitAnnexB(stream);
    expect(nals).toHaveLength(3);
    expect(Array.from(nals[0]!)).toEqual(SPS);
    expect(Array.from(nals[1]!)).toEqual(PPS);
    expect(Array.from(nals[2]!)).toEqual(IDR);
    expect(nals[0]!.at(-1)).not.toBe(0);
    expect(nals[1]!.at(-1)).not.toBe(0);
    expect(nals[2]!.at(-1)).not.toBe(0);
    expect(codecFromSps(stream)).toBe("avc1.42E01F");
    expect(annexBHasIdrSpsPps(stream)).toBe(true);

    const avcc = annexBToAvcc(stream);
    expect(avcc.byteLength).toBe(4 + IDR.length);
    expect(avcc[0]).toBe(0);
    expect(avcc[1]).toBe(0);
    expect(avcc[2]).toBe(0);
    expect(avcc[3]).toBe(IDR.length);
    expect(Array.from(avcc.subarray(4))).toEqual(IDR);

    const description = avcDecoderDescription(stream);
    expect(description).not.toBeNull();
    expect(description![0]).toBe(1);
    expect(description![6]).toBe(0);
    expect(description![7]).toBe(SPS.length);
    expect(Array.from(description!.subarray(8, 8 + SPS.length))).toEqual(SPS);
    const ppsOffset = 8 + SPS.length;
    expect(description![ppsOffset]).toBe(1);
    expect(description![ppsOffset + 1]).toBe(0);
    expect(description![ppsOffset + 2]).toBe(PPS.length);
    expect(Array.from(description!.subarray(ppsOffset + 3))).toEqual(PPS);
    expect(description!.byteLength).toBe(11 + SPS.length + PPS.length);
  });

  it("still splits 3-byte start codes and mixed 3/4-byte streams exactly", () => {
    expect(splitAnnexB(annexB3(SPS, PPS, IDR)).map((nal) => Array.from(nal))).toEqual([SPS, PPS, IDR]);
    const mixed = new Uint8Array([0, 0, 0, 1, ...SPS, 0, 0, 1, ...PPS, 0, 0, 0, 1, ...IDR]);
    expect(splitAnnexB(mixed).map((nal) => Array.from(nal))).toEqual([SPS, PPS, IDR]);
  });

  it("resets decodeFailures only after VideoDecoder outputs a frame", async () => {
    expect(h264DecodeFailureCount(2, "queued")).toBe(2);
    expect(h264DecodeFailureCount(2, "failed", "DataError")).toBe(3);
    expect(h264DecodeFailureCount(2, "decoded")).toBe(0);

    const source = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    const draw = source.slice(source.indexOf("const drawVideoFrame"), source.indexOf("const resetDecoder"));
    const decodeAt = source.indexOf("active.decode(");
    const queued = source.slice(decodeAt, source.indexOf("} catch (err)", decodeAt));
    expect(draw).toContain('h264DecodeFailureCount(decodeFailures, "decoded")');
    expect(queued).toContain('h264DecodeFailureCount(decodeFailures, "queued")');
    expect(queued).not.toContain("decodeFailures = 0");
    expect(source).not.toMatch(/active\.decode\([\s\S]*?\);\s*decodeFailures = 0;/);
  });

  it("reconfigures VideoDecoder when avcC description bytes change at the same codec string", () => {
    const allMonitors = annexB4(SPS_540, PPS, IDR);
    const primary = annexB4(SPS_1080, PPS, IDR);
    expect(codecFromSps(allMonitors)).toBe("avc1.42E028");
    expect(codecFromSps(primary)).toBe("avc1.42E028");
    const allKey = avcDescriptionKey(avcDecoderDescription(allMonitors));
    const primaryKey = avcDescriptionKey(avcDecoderDescription(primary));
    expect(allKey).not.toBe("");
    expect(primaryKey).not.toBe("");
    expect(allKey).not.toBe(primaryKey);
    expect(
      shouldReuseH264Decoder({
        decoderReady: true,
        configuredCodec: "avc1.42E028",
        nextCodec: "avc1.42E028",
        configuredDescriptionKey: allKey,
        nextDescriptionKey: allKey,
      }),
    ).toBe(true);
    expect(
      shouldReuseH264Decoder({
        decoderReady: true,
        configuredCodec: "avc1.42E028",
        nextCodec: "avc1.42E028",
        configuredDescriptionKey: allKey,
        nextDescriptionKey: primaryKey,
      }),
    ).toBe(false);
  });

  it("keeps software H.264 after a sticky hardware MFT failure and unlocks a mismatched remote binary", async () => {
    const hw = await readFile(path.join(root, "streamer/internal/encode/hw_windows.go"), "utf8");
    expect(hw).toContain("hwFailed");
    expect(hw).toContain("e.hwFailed = true");
    expect(hw).toContain("UseSoftwareH264(e.hwFailed)");
    expect(hw).toContain("falling back from hardware H.264 to software H.264");
    const encode = await readFile(path.join(root, "streamer/internal/encode/encode.go"), "utf8");
    expect(encode).toContain("retrying hardware after software fallback");
    expect(hw).toContain("switchToSoftware");
    expect(hw).toContain("guidMFMTMpeg2Level, H264LevelForFrame(width, height)");
    expect(hw).toContain("H.264 SPS codec");

    const session = await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8");
    expect(session).toContain("configuredDescriptionKey");
    expect(session).toContain("shouldReuseH264Decoder");

    const unlock = webrtcUnlockBinaryScript();
    expect(unlock).toContain("DarkHelpDesk-WebRTC");
    expect(unlock).toContain("dhd-webrtc.exe");
    expect(unlock).toContain("ExecutablePath.Equals($exe");
    expect(unlock).toContain("Stop-Process");
    expect(unlock).toContain("WEBRTC_UNLOCK_OK");
    expect(unlock).not.toContain("friend PC");

    const server = await readFile(path.join(root, "server/src/remote/webrtc.ts"), "utf8");
    const upload = server.slice(server.indexOf("const cached = await remoteCacheMatches"), server.indexOf('onStage?.("service")'));
    expect(upload).toContain("if (cached)");
    expect(upload).toContain("webrtcUnlockBinaryScript()");
    expect(upload.indexOf("if (cached)")).toBeLessThan(upload.indexOf("webrtcUnlockBinaryScript()"));
    expect(upload).toContain("sftpWriteFile");
  });
});
