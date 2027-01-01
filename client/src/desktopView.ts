export const ZOOM_MIN = 1;
export const ZOOM_MAX = 4;
export const SPLIT_MIN = 0.2;
export const SPLIT_MAX = 0.8;
export const SPLIT_DEFAULT = 0.5;

export interface ZoomPanState {
  zoom: number;
  panX: number;
  panY: number;
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return ZOOM_MIN;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));
}

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return SPLIT_DEFAULT;
  return Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, ratio));
}

export function swapSplitRatio(ratio: number): number {
  return clampSplitRatio(1 - clampSplitRatio(ratio));
}

export function resetZoomPan(): ZoomPanState {
  return { zoom: ZOOM_MIN, panX: 0, panY: 0 };
}

export function clampPan(panX: number, panY: number, zoom: number, viewWidth: number, viewHeight: number): { panX: number; panY: number } {
  const nextZoom = clampZoom(zoom);
  if (nextZoom <= ZOOM_MIN || viewWidth <= 0 || viewHeight <= 0) return { panX: 0, panY: 0 };
  const minX = viewWidth * (1 - nextZoom);
  const minY = viewHeight * (1 - nextZoom);
  return {
    panX: Math.min(0, Math.max(minX, panX)),
    panY: Math.min(0, Math.max(minY, panY)),
  };
}

export function zoomAtPoint(options: {
  zoom: number;
  panX: number;
  panY: number;
  nextZoom: number;
  cursorX: number;
  cursorY: number;
  viewWidth: number;
  viewHeight: number;
}): ZoomPanState {
  const zoom = clampZoom(options.zoom);
  const nextZoom = clampZoom(options.nextZoom);
  if (nextZoom <= ZOOM_MIN) return resetZoomPan();
  const contentX = (options.cursorX - options.panX) / zoom;
  const contentY = (options.cursorY - options.panY) / zoom;
  const pan = clampPan(options.cursorX - contentX * nextZoom, options.cursorY - contentY * nextZoom, nextZoom, options.viewWidth, options.viewHeight);
  return { zoom: nextZoom, panX: pan.panX, panY: pan.panY };
}

export function wheelZoomFactor(deltaY: number): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 1;
  return Math.exp(-deltaY * 0.0018);
}

export function formatZoomLabel(zoom: number): string {
  return `${clampZoom(zoom).toFixed(1)}x · Reset`;
}
