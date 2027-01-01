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

export interface MonitorRoute {
  id: string;
  captureIndex: number;
  tileId: string;
  trackMonitorId: string;
}

/** Pin, cap, stats, and the video track all address the streamer capture index for this monitor id. */
export function routeMonitorIdentity(
  streamerOrder: Array<{ id: string }>,
  monitorId: string,
): MonitorRoute | null {
  const captureIndex = streamerMonitorIndex(streamerOrder, monitorId);
  if (captureIndex < 0) return null;
  const trackMonitorId = streamerOrder[captureIndex]?.id ?? "";
  return { id: monitorId, captureIndex, tileId: monitorId, trackMonitorId };
}

export function screenshotCacheUrl(hostId: string, slot: "latest" | "previous", file: string, capturedAt?: string): string {
  const url = `/api/hosts/${encodeURIComponent(hostId)}/screenshots/cache/${slot}/${encodeURIComponent(file)}`;
  return capturedAt ? `${url}?v=${encodeURIComponent(capturedAt)}` : url;
}
