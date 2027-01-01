export type PriorityMode = "auto" | "follow" | "pin";

export const PRIORITY_DWELL_MS = 1000;

export interface PriorityRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DwellState {
  committed: number | null;
  candidate: number | null;
  since: number;
}

export function emptyDwell(): DwellState {
  return { committed: null, candidate: null, since: 0 };
}

export function rectVisibleArea(tile: PriorityRect, view: PriorityRect): number {
  const x1 = Math.max(tile.x, view.x);
  const y1 = Math.max(tile.y, view.y);
  const x2 = Math.min(tile.x + tile.width, view.x + view.width);
  const y2 = Math.min(tile.y + tile.height, view.y + view.height);
  return Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
}

export function mostVisibleIndex(
  areas: Array<{ index: number; visible: number }>,
  fallback: number | null = null,
): number | null {
  let best = fallback;
  let bestArea = -1;
  for (const row of areas) {
    if (row.visible > bestArea) {
      bestArea = row.visible;
      best = row.index;
    }
  }
  return bestArea > 0 ? best : fallback;
}

export function dwellClick(_state: DwellState, index: number, now: number): DwellState {
  return { committed: index, candidate: index, since: now };
}

export function dwellHover(
  state: DwellState,
  index: number | null,
  now: number,
  dwellMs = PRIORITY_DWELL_MS,
): DwellState {
  if (index == null) {
    return { ...state, candidate: null, since: now };
  }
  if (state.candidate !== index) {
    return { ...state, candidate: index, since: now };
  }
  if (now - state.since >= dwellMs) {
    return { committed: index, candidate: index, since: state.since };
  }
  return state;
}

export type FollowView = "single" | "native" | "side" | "zoomed";

export function followViewKind(options: {
  monitor: string;
  layout: "native" | "side";
  zoomed: boolean;
}): FollowView {
  if (options.monitor !== "all") return "single";
  if (options.zoomed) return "zoomed";
  if (options.layout === "native") return "native";
  return "side";
}

export function chooseFollowIndex(options: {
  view: FollowView;
  selectedIndex: number | null;
  visibleAreas?: Array<{ index: number; visible: number }>;
  dwell?: DwellState;
  fallback?: number | null;
}): number | null {
  if (options.view === "single") return options.selectedIndex;
  if (options.view === "native" || options.view === "zoomed") {
    return mostVisibleIndex(options.visibleAreas ?? [], options.fallback ?? options.selectedIndex);
  }
  return options.dwell?.committed ?? options.fallback ?? options.selectedIndex ?? 0;
}

export function resolvePriorityMonitor(options: {
  enabled: boolean;
  mode: PriorityMode;
  hostIndex: number | null;
  followIndex: number | null;
  pinIndex: number | null;
}): { send: number | null; display: number | null } {
  if (!options.enabled || options.mode === "auto") {
    return { send: null, display: options.hostIndex };
  }
  if (options.mode === "pin") {
    const index = options.pinIndex ?? options.followIndex ?? options.hostIndex;
    return { send: index, display: index };
  }
  const index = options.followIndex ?? options.hostIndex;
  return { send: index, display: index };
}

export function priorityModeLabel(mode: PriorityMode): string {
  if (mode === "auto") return "Auto (host mouse)";
  if (mode === "pin") return "Pin";
  return "Follow my view";
}

export function defaultPriorityMode(enabled: boolean): PriorityMode {
  return enabled ? "follow" : "auto";
}

export function readPriorityFromSearch(
  search = typeof window === "undefined" ? "" : window.location.search,
): { mode: PriorityMode | null; monitor: number | null } {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const rawMode = (params.get("priority") ?? "").trim().toLowerCase();
  let mode: PriorityMode | null = null;
  if (rawMode === "auto" || rawMode === "follow" || rawMode === "pin") mode = rawMode;
  const rawMonitor = params.get("priorityMonitor") ?? params.get("priority-monitor");
  let monitor: number | null = null;
  if (rawMonitor != null && rawMonitor !== "") {
    const parsed = Number(rawMonitor);
    if (Number.isInteger(parsed) && parsed >= 0) monitor = parsed;
  }
  return { mode, monitor };
}
