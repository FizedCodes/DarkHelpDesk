import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { clampPan, formatZoomLabel, resetZoomPan, wheelZoomFactor, zoomAtPoint, type ZoomPanState } from "../desktopView";

export function ZoomViewport({
  enabled,
  className,
  children,
  onZoomChange,
}: {
  enabled: boolean;
  className?: string;
  children: ReactNode;
  onZoomChange?: (zoom: number) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const panRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const [view, setView] = useState<ZoomPanState>(() => resetZoomPan());
  const viewRef = useRef(view);
  viewRef.current = view;
  const lastZoom = useRef(view.zoom);

  useEffect(() => {
    if (!enabled) setView(resetZoomPan());
  }, [enabled]);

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
      event.preventDefault();
      event.stopPropagation();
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
    if (!enabled || view.zoom <= 1) return;
    panRef.current = { x: event.clientX, y: event.clientY, panX: view.panX, panY: view.panY };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!panRef.current) return;
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect) return;
    const next = clampPan(
      panRef.current.panX + (event.clientX - panRef.current.x),
      panRef.current.panY + (event.clientY - panRef.current.y),
      view.zoom,
      rect.width,
      rect.height,
    );
    setView((prev) => ({ ...prev, panX: next.panX, panY: next.panY }));
  };
  const onPointerUp = () => {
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
