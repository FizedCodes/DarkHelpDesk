import { canvasContentBox, mapPointerToDesktop, type DesktopMonitorRect } from "./desktopUi";

export const TRACKPAD_TAP_MAX_PX = 10;
export const TRACKPAD_TAP_MAX_MS = 280;
export const TRACKPAD_DOUBLE_TAP_MS = 320;
export const TRACKPAD_MOVE_SEND_MS = 16;
export const LOUPE_SIZE = 136;
export const LOUPE_ZOOM = 2.5;
export const LOUPE_HOLD_MS = 900;

export interface NormalizedCursor {
  nx: number;
  ny: number;
}

export interface LoupeCropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export interface LoupePlacement {
  left: number;
  top: number;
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

export function loupeCropRect(
  canvasWidth: number,
  canvasHeight: number,
  nx: number,
  ny: number,
  loupeSize = LOUPE_SIZE,
  zoom = LOUPE_ZOOM,
): LoupeCropRect {
  const width = Math.max(1, canvasWidth);
  const height = Math.max(1, canvasHeight);
  const sw = Math.min(width, loupeSize / Math.max(0.1, zoom));
  const sh = Math.min(height, loupeSize / Math.max(0.1, zoom));
  const cx = clamp01(nx) * width;
  const cy = clamp01(ny) * height;
  return {
    sx: Math.min(Math.max(0, cx - sw / 2), Math.max(0, width - sw)),
    sy: Math.min(Math.max(0, cy - sh / 2), Math.max(0, height - sh)),
    sw,
    sh,
  };
}

export function loupePlacement(options: {
  cursorX: number;
  cursorY: number;
  viewportWidth: number;
  viewportHeight: number;
  loupeSize?: number;
}): LoupePlacement {
  const size = options.loupeSize ?? LOUPE_SIZE;
  const margin = 8;
  const preferLeft = options.cursorX > options.viewportWidth / 2;
  let left = preferLeft ? margin : Math.max(margin, options.viewportWidth - size - margin);
  let top = margin;
  const overlapsCursor =
    options.cursorX >= left - 12 &&
    options.cursorX <= left + size + 12 &&
    options.cursorY >= top - 12 &&
    options.cursorY <= top + size + 12;
  if (overlapsCursor) {
    top = Math.max(margin, options.cursorY - size - 18);
    left = Math.min(Math.max(margin, options.cursorX - size / 2), Math.max(margin, options.viewportWidth - size - margin));
  }
  if (top + size > options.viewportHeight - margin) {
    top = Math.max(margin, options.viewportHeight - size - margin);
  }
  return { left, top };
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
