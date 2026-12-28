import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useNavigate } from "react-router-dom";
import { withHostParam } from "../hostQuery";
import { primaryMonitorId } from "../desktopInput";
import { AudioMixer } from "./AudioMixer";
import { useDesktopSession } from "./DesktopSessionContext";
import { ZoomViewport } from "./ZoomViewport";

export const MINI_PLAYER_MIN_WIDTH = 280;
export const MINI_PLAYER_DEFAULT_WIDTH = 420;
export const MINI_PLAYER_DEFAULT_ASPECT = 16 / 9;
export const MINI_PLAYER_CONTROLS_START_OPEN = false;

export function miniPlayerAspectRatio(canvasWidth: number, canvasHeight: number): number {
  if (canvasWidth > 0 && canvasHeight > 0 && Number.isFinite(canvasWidth) && Number.isFinite(canvasHeight)) {
    return canvasWidth / canvasHeight;
  }
  return MINI_PLAYER_DEFAULT_ASPECT;
}

export function miniPlayerSizeForAspect(
  width: number,
  aspect: number,
  bounds?: { maxWidth?: number; maxHeight?: number },
): { w: number; h: number } {
  const safeAspect = aspect > 0 && Number.isFinite(aspect) ? aspect : MINI_PLAYER_DEFAULT_ASPECT;
  let w = Math.max(MINI_PLAYER_MIN_WIDTH, Math.round(width));
  if (bounds?.maxWidth && bounds.maxWidth > 0) {
    w = Math.min(w, Math.max(MINI_PLAYER_MIN_WIDTH, Math.round(bounds.maxWidth)));
  }
  let h = Math.max(1, Math.round(w / safeAspect));
  if (bounds?.maxHeight && bounds.maxHeight > 0 && h > bounds.maxHeight) {
    h = Math.max(1, Math.round(bounds.maxHeight));
    w = Math.max(MINI_PLAYER_MIN_WIDTH, Math.round(h * safeAspect));
    h = Math.max(1, Math.round(w / safeAspect));
  }
  return { w, h };
}

export function miniPlayerResizeSize(startW: number, dx: number, dy: number, aspect: number): { w: number; h: number } {
  const safeAspect = aspect > 0 && Number.isFinite(aspect) ? aspect : MINI_PLAYER_DEFAULT_ASPECT;
  const fromWidth = startW + dx;
  const fromHeight = (startW / safeAspect + dy) * safeAspect;
  const nextW = Math.abs(dx) >= Math.abs(dy) ? fromWidth : fromHeight;
  return miniPlayerSizeForAspect(nextW, safeAspect);
}

export function toggleMiniPlayerControls(currentlyOpen: boolean): boolean {
  return !currentlyOpen;
}

function viewportBounds(): { maxWidth: number; maxHeight: number } | undefined {
  if (typeof window === "undefined") return undefined;
  return {
    maxWidth: Math.max(MINI_PLAYER_MIN_WIDTH, window.innerWidth - 16),
    maxHeight: Math.max(1, window.innerHeight - 16),
  };
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && Boolean(target.closest("button,select,input,textarea,a,.mini-player-resize,.mixer-drawer"));
}

function isMiniPlayerZoomed(root: HTMLElement | null): boolean {
  return Boolean(root?.querySelector(".zoom-reset-pill"));
}

export function DesktopMiniPlayer({ visible }: { visible: boolean }) {
  const { snapshot, actions } = useDesktopSession();
  const navigate = useNavigate();
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ dx: number; dy: number } | null>(null);
  const resizeRef = useRef<{ x: number; y: number; w: number } | null>(null);
  const aspectRef = useRef(MINI_PLAYER_DEFAULT_ASPECT);
  const [aspect, setAspect] = useState(MINI_PLAYER_DEFAULT_ASPECT);
  const [size, setSize] = useState(() => miniPlayerSizeForAspect(MINI_PLAYER_DEFAULT_WIDTH, MINI_PLAYER_DEFAULT_ASPECT));
  const [pos, setPos] = useState(() => {
    const initial = miniPlayerSizeForAspect(MINI_PLAYER_DEFAULT_WIDTH, MINI_PLAYER_DEFAULT_ASPECT);
    return {
      x: typeof window === "undefined" ? 24 : Math.max(16, window.innerWidth - initial.w - 24),
      y: typeof window === "undefined" ? 24 : Math.max(16, window.innerHeight - initial.h - 24),
    };
  });
  const [mixerOpen, setMixerOpen] = useState(false);
  const [controlsOpen, setControlsOpen] = useState(MINI_PLAYER_CONTROLS_START_OPEN);

  aspectRef.current = aspect;

  useEffect(() => {
    if (!visible || !snapshot.live) return;
    const primary = primaryMonitorId(snapshot.monitors);
    if (primary && snapshot.monitor !== primary) actions?.setMonitor(primary);
    // Mini-player always pops out on Monitor 1 / Primary so UAC prompts stay readable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, snapshot.live]);

  useEffect(() => {
    if (!visible) return;
    let frame = 0;
    let lastW = 0;
    let lastH = 0;
    const draw = () => {
      const dest = canvasRef.current;
      const src = snapshot.canvas;
      if (dest && src && src.width > 0 && src.height > 0) {
        if (dest.width !== src.width) dest.width = src.width;
        if (dest.height !== src.height) dest.height = src.height;
        dest.getContext("2d")?.drawImage(src, 0, 0);
        if (src.width !== lastW || src.height !== lastH) {
          lastW = src.width;
          lastH = src.height;
          const nextAspect = miniPlayerAspectRatio(src.width, src.height);
          setAspect(nextAspect);
          setSize((prev) => miniPlayerSizeForAspect(prev.w, nextAspect, viewportBounds()));
        }
      }
      frame = window.requestAnimationFrame(draw);
    };
    frame = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(frame);
  }, [snapshot.canvas, visible]);

  if (!visible || !snapshot.live) return null;

  const onDragStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (resizeRef.current || isInteractiveTarget(event.target)) return;
    if (isMiniPlayerZoomed(rootRef.current)) return;
    dragRef.current = { dx: event.clientX - pos.x, dy: event.clientY - pos.y };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onDragMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (resizeRef.current) {
      const next = miniPlayerResizeSize(
        resizeRef.current.w,
        event.clientX - resizeRef.current.x,
        event.clientY - resizeRef.current.y,
        aspectRef.current,
      );
      setSize(miniPlayerSizeForAspect(next.w, aspectRef.current, viewportBounds()));
      return;
    }
    if (!dragRef.current) return;
    const x = Math.min(window.innerWidth - 80, Math.max(8, event.clientX - dragRef.current.dx));
    const y = Math.min(window.innerHeight - 80, Math.max(8, event.clientY - dragRef.current.dy));
    setPos({ x, y });
  };
  const onDragEnd = () => {
    dragRef.current = null;
    resizeRef.current = null;
  };

  return (
    <div
      ref={rootRef}
      className="mini-player"
      style={{ left: pos.x, top: pos.y, width: size.w, height: size.h }}
      onPointerDown={onDragStart}
      onPointerMove={onDragMove}
      onPointerUp={onDragEnd}
      onPointerCancel={onDragEnd}
      role="region"
      aria-label="Remote Desktop mini-player"
      data-view-only="true"
      data-controls-open={controlsOpen ? "true" : "false"}
    >
      <ZoomViewport enabled className="mini-player-video">
        <canvas ref={canvasRef} className="mini-player-canvas" />
      </ZoomViewport>
      <button
        type="button"
        className="mini-player-toggle"
        aria-expanded={controlsOpen}
        aria-controls="mini-player-controls"
        aria-label={controlsOpen ? "Hide mini-player controls" : "Show mini-player controls"}
        onClick={() => setControlsOpen((open) => toggleMiniPlayerControls(open))}
      >
        <span aria-hidden="true">{controlsOpen ? "⌃" : "⌄"}</span>
      </button>
      <div
        id="mini-player-controls"
        className={`mini-player-bar ${controlsOpen ? "mini-player-bar-open" : ""}`}
        aria-hidden={!controlsOpen}
      >
        <span className="mini-player-title">{snapshot.hostName || "Remote PC"} · View-Only</span>
        <div className="mini-player-actions">
          <select
            className="mini-player-select"
            value={snapshot.monitor}
            onChange={(event) => actions?.setMonitor(event.target.value)}
            aria-label="Mini-player monitor"
            tabIndex={controlsOpen ? 0 : -1}
          >
            <option value="all">All</option>
            {snapshot.monitors.map((item, index) => (
              <option key={item.id} value={item.id}>
                {index + 1}
                {item.primary ? " · Primary" : ""}
              </option>
            ))}
          </select>
          <button className="mini-player-btn" type="button" tabIndex={controlsOpen ? 0 : -1} onClick={() => setMixerOpen((prev) => !prev)}>
            Audio Mixer
          </button>
          <button
            className="mini-player-btn"
            type="button"
            tabIndex={controlsOpen ? 0 : -1}
            onClick={() => actions?.setLocalMuted(!snapshot.localMuted)}
          >
            {snapshot.localMuted ? "Unmute" : "Mute"}
          </button>
          <button
            className="mini-player-btn"
            type="button"
            tabIndex={controlsOpen ? 0 : -1}
            onClick={() => navigate(snapshot.hostId ? withHostParam("/desktop", snapshot.hostId) : "/desktop")}
          >
            Return to Desktop
          </button>
          <button
            className="mini-player-btn mini-player-btn-danger"
            type="button"
            tabIndex={controlsOpen ? 0 : -1}
            onClick={() => actions?.disconnect()}
          >
            Disconnect
          </button>
        </div>
      </div>
      <div
        className="mini-player-resize"
        onPointerDown={(event) => {
          event.stopPropagation();
          resizeRef.current = { x: event.clientX, y: event.clientY, w: size.w };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
      />
      <AudioMixer
        open={mixerOpen}
        state={snapshot.mixer}
        onClose={() => setMixerOpen(false)}
        onChange={(next) => actions?.applyMixer(next)}
        onRefresh={() => actions?.refreshMixer()}
      />
    </div>
  );
}
