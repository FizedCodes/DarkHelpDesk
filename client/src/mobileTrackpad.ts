import { canvasContentBox, mapPointerToDesktop, type DesktopMonitorRect } from "./desktopUi";

export const TRACKPAD_TAP_MAX_PX = 10;
export const TRACKPAD_TAP_MAX_MS = 280;
export const TRACKPAD_DOUBLE_TAP_MS = 320;
export const TRACKPAD_MOVE_SEND_MS = 16;
export const TRACKPAD_CLICK_HOLD_MS = 60;
export const MAGNIFY_STEPS = [1.5, 2, 3] as const;
export const MAGNIFY_DEFAULT_ZOOM = 2;
export const MAGNIFY_MIN_ZOOM = 1.5;
export const MAGNIFY_MAX_ZOOM = 3;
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
  let best: number = MAGNIFY_STEPS[0];
  let dist = Math.abs(zoom - best);
  for (const step of MAGNIFY_STEPS) {
    const next = Math.abs(zoom - step);
    if (next < dist) {
      best = step;
      dist = next;
    }
  }
  return best;
}

export function stepMagnifyZoom(zoom: number, direction: 1 | -1): number {
  const current = clampMagnifyZoom(zoom);
  const index = MAGNIFY_STEPS.indexOf(current as (typeof MAGNIFY_STEPS)[number]);
  const next = Math.min(MAGNIFY_STEPS.length - 1, Math.max(0, (index < 0 ? 1 : index) + direction));
  return MAGNIFY_STEPS[next] ?? MAGNIFY_DEFAULT_ZOOM;
}

export function cursorFollowPan(options: {
  zoom: number;
  nx: number;
  ny: number;
  viewWidth: number;
  viewHeight: number;
}): { panX: number; panY: number } {
  const zoom = clampMagnifyZoom(options.zoom);
  const width = Math.max(1, options.viewWidth);
  const height = Math.max(1, options.viewHeight);
  const cursorX = clamp01(options.nx) * width;
  const cursorY = clamp01(options.ny) * height;
  const panX = width / 2 - cursorX * zoom;
  const panY = height / 2 - cursorY * zoom;
  return {
    panX: Math.min(0, Math.max(width * (1 - zoom), panX)),
    panY: Math.min(0, Math.max(height * (1 - zoom), panY)),
  };
}

export function viewportZoomTransform(options: {
  active: boolean;
  zoom: number;
  nx: number;
  ny: number;
  viewWidth?: number;
  viewHeight?: number;
}): ViewportZoomTransform {
  if (!options.active) {
    return { transform: "none", transformOrigin: "50% 50%" };
  }
  const zoom = clampMagnifyZoom(options.zoom);
  const pan = cursorFollowPan({
    zoom,
    nx: options.nx,
    ny: options.ny,
    viewWidth: options.viewWidth ?? 1,
    viewHeight: options.viewHeight ?? 1,
  });
  return {
    transform: `translate(${pan.panX}px, ${pan.panY}px) scale(${zoom})`,
    transformOrigin: "0 0",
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

export function clickHoldDelayMs(holdMs = TRACKPAD_CLICK_HOLD_MS): number {
  return Math.max(0, holdMs);
}

export function fireTrackpadHaptic(options: {
  vibrate?: (pattern: number) => boolean;
  toggleSwitch?: () => void;
} = {}): void {
  try {
    options.vibrate?.(10);
  } catch {
    // Vibration is optional.
  }
  try {
    options.toggleSwitch?.();
  } catch {
    // iOS switch haptic is optional.
  }
}
