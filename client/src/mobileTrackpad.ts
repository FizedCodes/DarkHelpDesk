import { canvasContentBox, mapPointerToDesktop, type DesktopMonitorRect } from "./desktopUi";

export const TRACKPAD_TAP_MAX_PX = 10;
export const TRACKPAD_TAP_MAX_MS = 280;
export const TRACKPAD_DOUBLE_TAP_MS = 320;
export const TRACKPAD_MOVE_SEND_MS = 16;
export const MAGNIFY_DEFAULT_ZOOM = 2;
export const MAGNIFY_MIN_ZOOM = 1.5;
export const MAGNIFY_MAX_ZOOM = 4;
export const MAGNIFY_ZOOM_STEP = 0.5;

export interface NormalizedCursor {
  nx: number;
  ny: number;
}

export interface ViewportZoomTransform {
  transform: string;
  transformOrigin: string;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function applyTrackpadDelta(
  cursor: NormalizedCursor,
  dx: number,
  dy: number,
  surfaceWidth: number,
  surfaceHeight: number,
): NormalizedCursor {
  const width = Math.max(1, surfaceWidth);
  const height = Math.max(1, surfaceHeight);
  return {
    nx: clamp01(cursor.nx + dx / width),
    ny: clamp01(cursor.ny + dy / height),
  };
}

export function pointerTravel(dx: number, dy: number): number {
  return Math.hypot(dx, dy);
}

export function isTrackpadTap(options: { dx: number; dy: number; elapsedMs: number }): boolean {
  return pointerTravel(options.dx, options.dy) <= TRACKPAD_TAP_MAX_PX && options.elapsedMs <= TRACKPAD_TAP_MAX_MS;
}

export function isTrackpadDoubleTap(options: { elapsedMs: number; dx: number; dy: number }): boolean {
  return options.elapsedMs <= TRACKPAD_DOUBLE_TAP_MS && pointerTravel(options.dx, options.dy) <= TRACKPAD_TAP_MAX_PX * 2;
}

export function twoFingerScrollDelta(dy: number): number {
  if (!Number.isFinite(dy) || dy === 0) return 0;
  return dy;
}

export function clampMagnifyZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return MAGNIFY_DEFAULT_ZOOM;
  const stepped = Math.round(zoom / MAGNIFY_ZOOM_STEP) * MAGNIFY_ZOOM_STEP;
  return Math.min(MAGNIFY_MAX_ZOOM, Math.max(MAGNIFY_MIN_ZOOM, stepped));
}

export function stepMagnifyZoom(zoom: number, direction: 1 | -1): number {
  return clampMagnifyZoom(zoom + direction * MAGNIFY_ZOOM_STEP);
}

export function viewportZoomTransform(options: {
  active: boolean;
  zoom: number;
  nx: number;
  ny: number;
}): ViewportZoomTransform {
  if (!options.active) {
    return { transform: "none", transformOrigin: "50% 50%" };
  }
  const zoom = clampMagnifyZoom(options.zoom);
  return {
    transform: `scale(${zoom})`,
    transformOrigin: `${clamp01(options.nx) * 100}% ${clamp01(options.ny) * 100}%`,
  };
}

export function cursorOverlayPoint(options: {
  nx: number;
  ny: number;
  canvasRect: { left: number; top: number; width: number; height: number };
  sourceWidth: number;
  sourceHeight: number;
  containerRect: { left: number; top: number };
}): { left: number; top: number } | null {
  const box = canvasContentBox(options.canvasRect, options.sourceWidth, options.sourceHeight, "contain-top");
  if (box.width <= 0 || box.height <= 0) return null;
  return {
    left: box.left - options.containerRect.left + clamp01(options.nx) * box.width,
    top: box.top - options.containerRect.top + clamp01(options.ny) * box.height,
  };
}

export function normalizedCursorToDesktop(options: {
  nx: number;
  ny: number;
  canvas: { width: number; height: number; getBoundingClientRect: () => { left: number; top: number; width: number; height: number } };
  monitors: Array<DesktopMonitorRect | { id: string; x?: number; y?: number; width: number; height: number }>;
  activeMonitor: string;
  layout: "native" | "side";
}): { x: number; y: number } | null {
  const rect = options.canvas.getBoundingClientRect();
  const box = canvasContentBox(rect, options.canvas.width, options.canvas.height, options.layout === "side" ? "cover" : "contain-top");
  if (box.width <= 0 || box.height <= 0) return null;
  const monitors: DesktopMonitorRect[] = options.monitors.map((monitor) => ({
    id: monitor.id,
    x: monitor.x ?? 0,
    y: monitor.y ?? 0,
    width: monitor.width,
    height: monitor.height,
  }));
  return mapPointerToDesktop({
    clientX: box.left + clamp01(options.nx) * box.width,
    clientY: box.top + clamp01(options.ny) * box.height,
    rect,
    sourceWidth: options.canvas.width || 1,
    sourceHeight: options.canvas.height || 1,
    fit: options.layout === "side" ? "cover" : "contain-top",
    monitors,
    activeMonitor: options.activeMonitor,
  });
}

export function typedCharactersFromInput(previous: string, next: string): string {
  if (!next) return "";
  if (next.startsWith(previous)) return next.slice(previous.length);
  return next;
}

export function isForwardedControlKey(key: string): boolean {
  return key === "Backspace" || key === "Enter" || key === "Tab" || key === "Escape";
}
