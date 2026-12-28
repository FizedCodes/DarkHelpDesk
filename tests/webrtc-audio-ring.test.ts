import { describe, expect, it } from "vitest";
import { PCM_UNDERRUN_FADE, PCM_WORKLET_SOURCE, PcmRingQueue, fadeUnderrunHold, pcmFillMs, pcmShouldPlay } from "../client/src/webrtcAudio.js";

function stereoChunk(frames: number, start = 0): Float32Array {
  const chunk = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    chunk[i * 2] = (start + i) / 1000;
    chunk[i * 2 + 1] = (start + i) / 1000;
  }
  return chunk;
}

describe("PCM worklet ring accounting", () => {
  it("keeps queuedSamples exact across 50 continuous 20 ms chunks without false silence", () => {
    const sampleRate = 48000;
    const framesPerChunk = sampleRate / 50;
    const ring = new PcmRingQueue(Math.round(sampleRate * 0.3) * 2);
    let primed = false;
    let silentQuanta = 0;
    let pulled = 0;

    for (let chunkIndex = 0; chunkIndex < 60; chunkIndex += 1) {
      ring.push(stereoChunk(framesPerChunk, chunkIndex * framesPerChunk));
      expect(ring.queuedSamples).toBeGreaterThanOrEqual(0);
      const fill = pcmFillMs(ring.queuedSamples, sampleRate);
      if (!primed && pcmShouldPlay(fill, false)) primed = true;
      if (!primed) continue;
      for (let frame = 0; frame < framesPerChunk; frame += 1) {
        const ok = ring.pullFrame();
        if (!ok) silentQuanta += 1;
        else pulled += 1;
        expect(ring.queuedSamples).toBeGreaterThanOrEqual(0);
        const remaining = ring.queue.reduce((sum, chunk, index) => {
          if (index === 0) return sum + Math.max(0, chunk.length - ring.offset);
          return sum + chunk.length;
        }, 0);
        expect(ring.queuedSamples).toBe(remaining);
      }
    }

    expect(primed).toBe(true);
    expect(pulled).toBeGreaterThan(50 * framesPerChunk * 0.8);
    expect(silentQuanta).toBe(0);
    expect(ring.queuedSamples).toBeGreaterThan(0);
    expect(pcmFillMs(ring.queuedSamples, sampleRate)).toBeLessThan(80);
  });

  it("does not double-subtract a consumed chunk and never allocates a frame pair in the worklet", () => {
    expect(PCM_WORKLET_SOURCE).toContain("return false");
    expect(PCM_WORKLET_SOURCE).toContain("this.holdL = frame[this.offset]");
    expect(PCM_WORKLET_SOURCE).not.toContain("return [left, right]");
    expect(PCM_WORKLET_SOURCE).not.toContain("this.queuedSamples -= this.queue[0].length");
    expect(PCM_WORKLET_SOURCE).toContain("dropped.length - (wasFirstChunk ? this.offset : 0)");
    expect(PCM_WORKLET_SOURCE).toContain("this.fillMs() < 50");
    expect(PCM_WORKLET_SOURCE).not.toContain("fill <= 8");
    expect(PCM_WORKLET_SOURCE).toContain("this.primed = true");
  });

  it("fades underrun samples toward zero instead of jumping discontinuously", () => {
    expect(PCM_UNDERRUN_FADE).toBe(0.96);
    expect(PCM_WORKLET_SOURCE).toContain("this.holdL *= 0.96");
    expect(PCM_WORKLET_SOURCE).toContain("this.holdR *= 0.96");
    expect(PCM_WORKLET_SOURCE).not.toContain("this.holdL = 0;\n          this.holdR = 0;");

    let holdL = 0.8;
    let holdR = -0.5;
    const left: number[] = [];
    const right: number[] = [];
    for (let i = 0; i < 96; i += 1) {
      ({ holdL, holdR } = fadeUnderrunHold(holdL, holdR));
      left.push(holdL);
      right.push(holdR);
    }
    expect(left[0]).toBeCloseTo(0.8 * 0.96, 8);
    expect(Math.abs(left[0]!)).toBeLessThan(0.8);
    expect(left[0]).not.toBe(0);
    for (let i = 1; i < left.length; i += 1) {
      expect(Math.abs(left[i]!)).toBeLessThan(Math.abs(left[i - 1]!));
      expect(Math.abs(right[i]!)).toBeLessThan(Math.abs(right[i - 1]!));
      expect(Math.abs(left[i]! - left[i - 1]!)).toBeLessThan(0.04);
    }
    expect(Math.abs(left[left.length - 1]!)).toBeLessThan(0.02);
    expect(Math.abs(right[right.length - 1]!)).toBeLessThan(0.02);
  });
});
