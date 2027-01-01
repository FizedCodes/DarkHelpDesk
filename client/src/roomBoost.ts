export const ROOM_BOOST = {
  highpassHz: 140,
  speechHz: [700, 1800, 3200] as const,
  speechGainDb: 7,
  compressor: { threshold: -34, knee: 28, ratio: 10, attack: 0.004, release: 0.16 },
  makeup: 2.6,
  limiter: { threshold: -1.2, knee: 0, ratio: 20, attack: 0.001, release: 0.05 },
};

export interface RoomBoostChain {
  input: GainNode;
  setEnabled: (enabled: boolean) => void;
  disconnect: () => void;
}

/** Viewer-side conversation boost. Nothing in this graph runs on the remote PC. */
export function createRoomBoost(ctx: AudioContext, destination: AudioNode): RoomBoostChain {
  const input = ctx.createGain();
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  dry.gain.value = 1;
  wet.gain.value = 0;

  const highpass = ctx.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.value = ROOM_BOOST.highpassHz;
  highpass.Q.value = 0.7;

  const bands = ROOM_BOOST.speechHz.map((hz) => {
    const band = ctx.createBiquadFilter();
    band.type = "peaking";
    band.frequency.value = hz;
    band.Q.value = 1.1;
    band.gain.value = ROOM_BOOST.speechGainDb;
    return band;
  });

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = ROOM_BOOST.compressor.threshold;
  compressor.knee.value = ROOM_BOOST.compressor.knee;
  compressor.ratio.value = ROOM_BOOST.compressor.ratio;
  compressor.attack.value = ROOM_BOOST.compressor.attack;
  compressor.release.value = ROOM_BOOST.compressor.release;

  const makeup = ctx.createGain();
  makeup.gain.value = ROOM_BOOST.makeup;

  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = ROOM_BOOST.limiter.threshold;
  limiter.knee.value = ROOM_BOOST.limiter.knee;
  limiter.ratio.value = ROOM_BOOST.limiter.ratio;
  limiter.attack.value = ROOM_BOOST.limiter.attack;
  limiter.release.value = ROOM_BOOST.limiter.release;

  input.connect(dry);
  dry.connect(destination);
  input.connect(highpass);
  let node: AudioNode = highpass;
  for (const band of bands) {
    node.connect(band);
    node = band;
  }
  node.connect(compressor);
  compressor.connect(makeup);
  makeup.connect(limiter);
  limiter.connect(wet);
  wet.connect(destination);

  return {
    input,
    setEnabled: (enabled: boolean) => {
      const now = ctx.currentTime;
      dry.gain.setTargetAtTime(enabled ? 0 : 1, now, 0.02);
      wet.gain.setTargetAtTime(enabled ? 1 : 0, now, 0.02);
    },
    disconnect: () => {
      input.disconnect();
      dry.disconnect();
      wet.disconnect();
      highpass.disconnect();
      for (const band of bands) band.disconnect();
      compressor.disconnect();
      makeup.disconnect();
      limiter.disconnect();
    },
  };
}
