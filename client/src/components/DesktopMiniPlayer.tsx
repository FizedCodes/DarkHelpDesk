import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useNavigate } from "react-router-dom";
import { withHostParam } from "../hostQuery";
import { primaryMonitorId } from "../desktopInput";
import { AudioMixer } from "./AudioMixer";
import { useDesktopSession } from "./DesktopSessionContext";
import { ZoomViewport } from "./ZoomViewport";

const MIN_WIDTH = 280;
const MIN_HEIGHT = 180;

export function DesktopMiniPlayer({ visible }: { visible: boolean }) {
  const { snapshot, actions } = useDesktopSession();
  const navigate = useNavigate();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ dx: number; dy: number } | null>(null);
  const resizeRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
  const [pos, setPos] = useState(() => ({
    x: typeof window === "undefined" ? 24 : Math.max(16, window.innerWidth - 444),
    y: typeof window === "undefined" ? 24 : Math.max(16, window.innerHeight - 284),
  }));
  const [size, setSize] = useState({ w: 420, h: 260 });
  const [mixerOpen, setMixerOpen] = useState(false);
  const [hover, setHover] = useState(false);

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
    const draw = () => {
      const dest = canvasRef.current;
      const src = snapshot.canvas;
      if (dest && src && src.width > 0 && src.height > 0) {
        dest.width = src.width;
        dest.height = src.height;
        dest.getContext("2d")?.drawImage(src, 0, 0);
      }
      frame = window.requestAnimationFrame(draw);
    };
    frame = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(frame);
  }, [snapshot.canvas, visible]);

  if (!visible || !snapshot.live) return null;

  const onDragStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button,select")) return;
    dragRef.current = { dx: event.clientX - pos.x, dy: event.clientY - pos.y };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onDragMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (resizeRef.current) {
      const nextW = Math.max(MIN_WIDTH, resizeRef.current.w + (event.clientX - resizeRef.current.x));
      const nextH = Math.max(MIN_HEIGHT, resizeRef.current.h + (event.clientY - resizeRef.current.y));
      setSize({ w: nextW, h: nextH });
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
      className="mini-player"
      style={{ left: pos.x, top: pos.y, width: size.w, height: size.h }}
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onPointerMove={onDragMove}
      onPointerUp={onDragEnd}
      role="region"
      aria-label="Remote Desktop mini-player"
    >
      <div className={`mini-player-bar ${hover ? "mini-player-bar-visible" : ""}`} onPointerDown={onDragStart}>
        <span className="truncate text-xs font-semibold">{snapshot.hostName || "Remote PC"} · View-Only</span>
        <div className="flex flex-wrap items-center gap-1">
          <select
            className="input mini-player-select"
            value={snapshot.monitor}
            onChange={(event) => actions?.setMonitor(event.target.value)}
            aria-label="Mini-player monitor"
          >
            <option value="all">All</option>
            {snapshot.monitors.map((item, index) => (
              <option key={item.id} value={item.id}>
                {index + 1}
                {item.primary ? " · Primary" : ""}
              </option>
            ))}
          </select>
          <button className="btn text-[10px]" onClick={() => setMixerOpen((prev) => !prev)}>
            Audio Mixer
          </button>
          <button className="btn text-[10px]" onClick={() => actions?.setLocalMuted(!snapshot.localMuted)}>
            {snapshot.localMuted ? "Unmute" : "Mute"}
          </button>
          <button
            className="btn text-[10px]"
            onClick={() => navigate(snapshot.hostId ? withHostParam("/desktop", snapshot.hostId) : "/desktop")}
          >
            Return to Remote Desktop
          </button>
          <button className="btn btn-danger text-[10px]" onClick={() => actions?.disconnect()}>
            Disconnect
          </button>
        </div>
      </div>
      <ZoomViewport enabled className="mini-player-video">
        <canvas ref={canvasRef} className="mini-player-canvas" />
      </ZoomViewport>
      <div
        className="mini-player-resize"
        onPointerDown={(event) => {
          event.stopPropagation();
          resizeRef.current = { x: event.clientX, y: event.clientY, w: size.w, h: size.h };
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
