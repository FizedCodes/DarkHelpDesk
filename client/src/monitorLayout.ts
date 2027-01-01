export function sortMonitorsByPhysical<T extends { x: number; y: number }>(monitors: T[]): T[] {
  return [...monitors].sort((a, b) => a.x - b.x || a.y - b.y);
}

/** Capture index used by streamer packets and per-monitor stats. */
export function streamerMonitorIndex(monitors: Array<{ id: string }>, id: string): number {
  return monitors.findIndex((row) => row.id === id);
}

export function monitorStatRow<T>(
  stats: Record<string, T> | undefined,
  monitorId: string,
  streamerIndex: number,
): T | undefined {
  if (!stats) return undefined;
  if (Object.prototype.hasOwnProperty.call(stats, monitorId)) return stats[monitorId];
  if (streamerIndex >= 0) return stats[String(streamerIndex)];
  return undefined;
}

export function screenshotCacheUrl(hostId: string, slot: "latest" | "previous", file: string, capturedAt?: string): string {
  const url = `/api/hosts/${encodeURIComponent(hostId)}/screenshots/cache/${slot}/${encodeURIComponent(file)}`;
  return capturedAt ? `${url}?v=${encodeURIComponent(capturedAt)}` : url;
}
