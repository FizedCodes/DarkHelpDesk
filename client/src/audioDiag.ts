export interface RtcAudioTrackStats {
  id: string;
  packetsReceived: number;
  packetsLost: number;
  jitter: number;
  concealedSamples: number;
  totalSamplesReceived: number;
  insertedSamplesForDeceleration: number;
  removedSamplesForAcceleration: number;
  audioLevel: number;
}

export interface ViewerAudioDiag {
  at: number;
  rtcTracks: RtcAudioTrackStats[];
  rtcAudio: "present" | "none";
  desktopPackets: number;
  micPackets: number;
  path: "mixed" | "split";
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Remote Desktop audio is ADPCM on the media socket, so getStats often has no inbound audio track. */
export function readRtcAudioStats(stats: RTCStatsReport): RtcAudioTrackStats[] {
  const tracks: RtcAudioTrackStats[] = [];
  stats.forEach((row) => {
    const item = row as Record<string, unknown>;
    const kind = item.kind ?? item.mediaType;
    if (item.type !== "inbound-rtp" || kind !== "audio") return;
    tracks.push({
      id: String(item.id ?? tracks.length),
      packetsReceived: num(item.packetsReceived),
      packetsLost: num(item.packetsLost),
      jitter: num(item.jitter),
      concealedSamples: num(item.concealedSamples),
      totalSamplesReceived: num(item.totalSamplesReceived),
      insertedSamplesForDeceleration: num(item.insertedSamplesForDeceleration),
      removedSamplesForAcceleration: num(item.removedSamplesForAcceleration),
      audioLevel: num(item.audioLevel),
    });
  });
  return tracks;
}

export function formatAudioDiag(diag: ViewerAudioDiag): string {
  const rtc = diag.rtcTracks.length === 0
    ? "rtc audio none"
    : diag.rtcTracks.map((track) => {
      const conceal = track.totalSamplesReceived > 0 ? track.concealedSamples / track.totalSamplesReceived : 0;
      return `rtc ${track.id} rx ${track.packetsReceived} lost ${track.packetsLost} jitter ${track.jitter.toFixed(3)} conceal ${conceal.toFixed(3)} ins ${track.insertedSamplesForDeceleration} rem ${track.removedSamplesForAcceleration} level ${track.audioLevel.toFixed(3)}`;
    }).join(" · ");
  return `${diag.path} · desk ${diag.desktopPackets} · mic ${diag.micPackets} · ${rtc}`;
}
