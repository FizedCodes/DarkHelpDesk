export type ListenMode = "voice" | "room";

export const ROOM_LISTEN = {
  highpassHz: 120,
  presenceHz: 2500,
  presenceDb: 6,
  lowpassHz: 8000,
  maxAttenuationDb: 11,
  gateRms: 0.012,
};

export interface RoomListenChain {
  input: GainNode;
  setMode: (mode: ListenMode) => void;
  disconnect: () => void;
}

const ROOM_WORKLET = `
class DhdRoomListen extends AudioWorkletProcessor {
  constructor() {
    super();
    this.noise = 0.01;
    this.gain = 1;
    this.floor = Math.pow(10, -11 / 20);
  }
  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input[0] || !output || !output[0]) return true;
    const left = input[0];
    const right = input[1] || input[0];
    let sum = 0;
    for (let i = 0; i < left.length; i += 1) {
      const sample = left[i] || 0;
      sum += sample * sample;
    }
    const rms = Math.sqrt(sum / Math.max(1, left.length));
    if (rms < this.noise * 1.6) this.noise = this.noise * 0.95 + rms * 0.05;
    let want = 1;
    if (rms < Math.max(0.008, this.noise * 2.2)) {
      const ratio = rms / Math.max(0.008, this.noise * 2.2);
      want = Math.max(this.floor, ratio);
    }
    this.gain += (want - this.gain) * (want < this.gain ? 0.2 : 0.05);
    for (let i = 0; i < left.length; i += 1) {
      output[0][i] = (left[i] || 0) * this.gain;
      if (output[1]) output[1][i] = (right[i] || 0) * this.gain;
    }
    return true;
  }
}
registerProcessor("dhd-room-listen", DhdRoomListen);
`;

/** Viewer-side Room path. Voice mode is a dry pass-through of the received mix. */
export function createRoomListen(ctx: AudioContext, destination: AudioNode): RoomListenChain {
  const input = ctx.createGain();
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  dry.gain.value = 1;
  wet.gain.value = 0;

  const highpass = ctx.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.value = ROOM_LISTEN.highpassHz;
  highpass.Q.value = 0.7;

  const presence = ctx.createBiquadFilter();
  presence.type = "peaking";
  presence.frequency.value = ROOM_LISTEN.presenceHz;
  presence.Q.value = 1;
  presence.gain.value = ROOM_LISTEN.presenceDb;

  const lowpass = ctx.createBiquadFilter();
  lowpass.type = "lowpass";
  lowpass.frequency.value = ROOM_LISTEN.lowpassHz;
  lowpass.Q.value = 0.7;

  const agc = ctx.createGain();
  agc.gain.value = 1;
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  const samples = new Float32Array(analyser.fftSize);

  input.connect(dry);
  dry.connect(destination);
  input.connect(highpass);
  highpass.connect(presence);
  presence.connect(lowpass);
  lowpass.connect(agc);
  agc.connect(analyser);
  agc.connect(wet);
  wet.connect(destination);

  let mode: ListenMode = "voice";
  let worklet: AudioWorkletNode | null = null;
  const blob = new Blob([ROOM_WORKLET], { type: "application/javascript" });
  const url = URL.createObjectURL(blob);
  void ctx.audioWorklet?.addModule(url).then(() => {
    URL.revokeObjectURL(url);
    if (!ctx.audioWorklet) return;
    worklet = new AudioWorkletNode(ctx, "dhd-room-listen", { outputChannelCount: [2] });
    try { lowpass.disconnect(); } catch { /* ignore */ }
    lowpass.connect(worklet);
    worklet.connect(agc);
  }).catch(() => URL.revokeObjectURL(url));

  const timer = globalThis.setInterval(() => {
    if (mode !== "room") return;
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (let i = 0; i < samples.length; i += 1) sum += (samples[i] ?? 0) ** 2;
    const rms = Math.sqrt(sum / samples.length);
    if (rms < ROOM_LISTEN.gateRms) return;
    const want = Math.max(1, Math.min(4, 0.12 / rms));
    const next = agc.gain.value + (want - agc.gain.value) * 0.08;
    agc.gain.setTargetAtTime(next, ctx.currentTime, 0.05);
  }, 50);

  return {
    input,
    setMode: (next) => {
      mode = next;
      const now = ctx.currentTime;
      dry.gain.setTargetAtTime(next === "room" ? 0 : 1, now, 0.02);
      wet.gain.setTargetAtTime(next === "room" ? 1 : 0, now, 0.02);
      if (next !== "room") agc.gain.setTargetAtTime(1, now, 0.02);
    },
    disconnect: () => {
      globalThis.clearInterval(timer);
      input.disconnect();
      dry.disconnect();
      wet.disconnect();
      highpass.disconnect();
      presence.disconnect();
      lowpass.disconnect();
      worklet?.disconnect();
      agc.disconnect();
      analyser.disconnect();
    },
  };
}
