export function sortMonitorsByPhysical<T extends { x: number; y: number }>(monitors: T[]): T[] {
  return [...monitors].sort((a, b) => a.x - b.x || a.y - b.y);
}

export function screenshotCacheUrl(hostId: string, slot: "latest" | "previous", file: string): string {
  return `/api/hosts/${encodeURIComponent(hostId)}/screenshots/cache/${slot}/${encodeURIComponent(file)}`;
}
