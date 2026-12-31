export interface MonitorListItem {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
  adapterVendor?: number;
  internal?: boolean;
}

export function isVirtualSession0Monitor(monitors: Array<{ name?: string; width?: number; height?: number }>): boolean {
  if (monitors.length !== 1) return false;
  const item = monitors[0]!;
  const name = String(item.name ?? "").toLowerCase();
  if (name.includes("windisc") || name.includes("microsoft basic display")) return true;
  return item.width === 1024 && item.height === 768 && (name.includes("disc") || name.includes("virtual"));
}

export function shouldAcceptMonitorList(
  current: MonitorListItem[],
  next: MonitorListItem[],
  options: { live?: boolean; fromStreamer?: boolean } = {},
): boolean {
  if (next.length === 0) return false;
  if (isVirtualSession0Monitor(next)) return false;
  if (options.fromStreamer) return true;
  if (current.length > 1 && next.length < current.length) return false;
  if (options.live && current.length > 1 && next.length <= 1) return false;
  return true;
}

export function resolveSelectedMonitor(
  selected: string,
  monitors: Array<{ id: string; primary?: boolean }>,
): string {
  if (selected === "all") return "all";
  if (monitors.some((item) => item.id === selected)) return selected;
  return monitors.find((item) => item.primary)?.id ?? monitors[0]?.id ?? "all";
}

export function combinedMonitorAspect(monitors: Array<{ x: number; y: number; width: number; height: number }>): number {
  if (monitors.length === 0) return 16 / 9;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const item of monitors) {
    minX = Math.min(minX, item.x);
    minY = Math.min(minY, item.y);
    maxX = Math.max(maxX, item.x + item.width);
    maxY = Math.max(maxY, item.y + item.height);
  }
  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  return width / height;
}
