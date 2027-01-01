import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { clampPan, formatZoomLabel, resetZoomPan, wheelZoomFactor, zoomAtPoint, type ZoomPanState } from "../desktopView";
import { DEFAULT_ZOOM_WHEEL_MODIFIER, type ZoomWheelModifier, wheelZoomModifierActive } from "../viewerLocalPrefs";

export function ZoomViewport({
  enabled,
  className,
  children,
  onZoomChange,
  zoomLevel,
  wheelZoom = false,
  wheelModifier = DEFAULT_ZOOM_WHEEL_MODIFIER,
  onWheelZoom,
}: {
  enabled: boolean;
  wheelZoom?: boolean;
  wheelModifier?: ZoomWheelModifier;
  onWheelZoom?: () => void;
  className?: string;
  children: ReactNode;
  onZoomChange?: (zoom: number) => void;
  zoomLevel?: number;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const panRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const pinchRef = useRef<{ distance: number; zoom: number } | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const [view, setView] = useState<ZoomPanState>(() => resetZoomPan());
  const viewRef = useRef(view);
  viewRef.current = view;
  const wheelZoomRef = useRef(wheelZoom);
  wheelZoomRef.current = wheelZoom;
  const wheelModifierRef = useRef(wheelModifier);
  wheelModifierRef.current = wheelModifier;
  const onWheelZoomRef = useRef(onWheelZoom);
  onWheelZoomRef.current = onWheelZoom;
  const lastZoom = useRef(view.zoom);

  useEffect(() => {
    if (!enabled) setView(resetZoomPan());
  }, [enabled]);

  useEffect(() => {
    if (zoomLevel == null) return;
    setView((prev) => (prev.zoom === zoomLevel ? prev : { ...prev, zoom: zoomLevel, panX: zoomLevel <= 1 ? 0 : prev.panX, panY: zoomLevel <= 1 ? 0 : prev.panY }));
  }, [zoomLevel]);

  useEffect(() => {
    if (lastZoom.current !== view.zoom) {
      lastZoom.current = view.zoom;
      onZoomChange?.(view.zoom);
    }
  }, [view.zoom, onZoomChange]);

  useEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => {
      if (!enabled) return;
      if (!wheelZoomModifierActive(event, wheelModifierRef.current, wheelZoomRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      onWheelZoomRef.current?.();
      const rect = node.getBoundingClientRect();
      const current = viewRef.current;
      const nextZoom = current.zoom * wheelZoomFactor(event.deltaY);
      setView(
        zoomAtPoint({
          zoom: current.zoom,
          panX: current.panX,
          panY: current.panY,
          nextZoom,
          cursorX: event.clientX - rect.left,
          cursorY: event.clientY - rect.top,
          viewWidth: rect.width,
          viewHeight: rect.height,
        }),
      );
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, [enabled]);

  const reset = () => setView(resetZoomPan());

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!enabled) return;
    if (isInteractiveTarget(event.target)) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    event.currentTarget.setPointerCapture(event.pointerId);
    if (pointersRef.current.size >= 2) {
      const points = [...pointersRef.current.values()];
      pinchRef.current = {
        distance: Math.hypot(points[0]!.x - points[1]!.x, points[0]!.y - points[1]!.y),
        zoom: view.zoom,
      };
      panRef.current = null;
      return;
    }
    if (view.zoom <= 1) return;
    panRef.current = { x: event.clientX, y: event.clientY, panX: view.panX, panY: view.panY };
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pointersRef.current.has(event.pointerId)) {
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect) return;
    if (pinchRef.current && pointersRef.current.size >= 2) {
      const points = [...pointersRef.current.values()];
      const distance = Math.hypot(points[0]!.x - points[1]!.x, points[0]!.y - points[1]!.y);
      const midX = (points[0]!.x + points[1]!.x) / 2 - rect.left;
      const midY = (points[0]!.y + points[1]!.y) / 2 - rect.top;
      const nextZoom = pinchRef.current.zoom * (distance / Math.max(1, pinchRef.current.distance));
      const current = viewRef.current;
      setView(
        zoomAtPoint({
          zoom: current.zoom,
          panX: current.panX,
          panY: current.panY,
          nextZoom,
          cursorX: midX,
          cursorY: midY,
          viewWidth: rect.width,
          viewHeight: rect.height,
        }),
      );
      return;
    }
    if (!panRef.current) return;
    const next = clampPan(
      panRef.current.panX + (event.clientX - panRef.current.x),
      panRef.current.panY + (event.clientY - panRef.current.y),
      view.zoom,
      rect.width,
      rect.height,
    );
    setView((prev) => ({ ...prev, panX: next.panX, panY: next.panY }));
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(event.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;
    panRef.current = null;
  };

  return (
    <div
      ref={rootRef}
      className={`zoom-viewport ${className ?? ""}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onDoubleClick={() => {
        if (enabled) reset();
      }}
    >
      <div
        className="zoom-viewport-content"
        style={{ transform: `translate(${view.panX}px, ${view.panY}px) scale(${view.zoom})` }}
      >
        {children}
      </div>
      {enabled && view.zoom > 1 ? (
        <button className="zoom-reset-pill" onClick={reset} type="button">
          {formatZoomLabel(view.zoom)}
        </button>
      ) : null}
    </div>
  );
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest("input, select, textarea, button, label, a, [data-no-zoom-drag]"));
}
