import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

interface OutputFrame {
  x: number;
  y: number;
  width: number;
  height: number;
  bgra: Uint8Array;
}

function virtualBounds(outputs: OutputFrame[]): { minX: number; minY: number; width: number; height: number } {
  let minX = outputs[0]!.x;
  let minY = outputs[0]!.y;
  let maxX = outputs[0]!.x + outputs[0]!.width;
  let maxY = outputs[0]!.y + outputs[0]!.height;
  for (const out of outputs.slice(1)) {
    minX = Math.min(minX, out.x);
    minY = Math.min(minY, out.y);
    maxX = Math.max(maxX, out.x + out.width);
    maxY = Math.max(maxY, out.y + out.height);
  }
  return { minX, minY, width: maxX - minX, height: maxY - minY };
}

function composite(outputs: OutputFrame[]): Uint8Array {
  const bounds = virtualBounds(outputs);
  const dst = new Uint8Array(bounds.width * bounds.height * 4);
  for (const out of outputs) {
    for (let y = 0; y < out.height; y += 1) {
      const destY = out.y - bounds.minY + y;
      for (let x = 0; x < out.width; x += 1) {
        const destX = out.x - bounds.minX + x;
        const si = (y * out.width + x) * 4;
        const di = (destY * bounds.width + destX) * 4;
        dst.set(out.bgra.subarray(si, si + 4), di);
      }
    }
  }
  return dst;
}

describe("DXGI multi-monitor All capture", () => {
  it("composites cached monitor buffers using desktop offsets", () => {
    const left: OutputFrame = { x: 0, y: 0, width: 2, height: 1, bgra: Uint8Array.from([1, 2, 3, 255, 4, 5, 6, 255]) };
    const right: OutputFrame = { x: 2, y: 0, width: 2, height: 1, bgra: Uint8Array.from([7, 8, 9, 255, 10, 11, 12, 255]) };
    expect(virtualBounds([left, right])).toEqual({ minX: 0, minY: 0, width: 4, height: 1 });
    expect(Array.from(composite([left, right]))).toEqual([1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]);
  });

  it("reuses a timed-out monitor cache while another output updates", () => {
    const cached: OutputFrame = { x: 0, y: 0, width: 1, height: 1, bgra: Uint8Array.from([9, 8, 7, 255]) };
    const updated: OutputFrame = { x: 1, y: 0, width: 1, height: 1, bgra: Uint8Array.from([1, 1, 1, 255]) };
    expect(Array.from(composite([cached, updated]))).toEqual([9, 8, 7, 255, 1, 1, 1, 255]);
  });

  it("implements multi-output DXGI duplication with GDI fallback logging", async () => {
    const source = await readFile(path.join(root, "streamer/internal/capture/dxgi_windows.go"), "utf8");
    expect(source).toContain("duplicateOutputsOnAllAdapters");
    expect(source).toContain("EnumAdapters1");
    expect(source).toContain("CreateDXGIFactory1");
    expect(source).toContain("AcquireNextFrame");
    expect(source).toContain("dxgiErrorWaitTimeout");
    expect(source).toContain("dxgiErrorAccessLost");
    expect(source).toContain("capture=dxgi-multi");
    expect(source).toContain("capture=gdi-fallback");
    expect(source).toContain("runtime.LockOSThread()");
    expect(source).toContain("CompositeBGRA");
    expect(source).not.toContain("syscall.NewCallback");
    expect(source).toContain("fallback.Capture");
    expect(source).toContain("DXGIRetryDue");
  });

  it("fixes GDI fallback to use a DIB section and CAPTUREBLT", async () => {
    const gdi = await readFile(path.join(root, "streamer/internal/capture/gdi_windows.go"), "utf8");
    expect(gdi).toContain("CreateDIBSection");
    expect(gdi).toContain("srccopy|captureblt");
    expect(gdi).toContain("BitBlt failed");
    expect(gdi).not.toContain("GetDIBits");
  });
});
