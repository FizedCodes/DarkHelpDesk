import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createWheelScaler } from "../../desktopInput";
import {
  applyTrackpadDelta,
  cursorOverlayPoint,
  isForwardedControlKey,
  isTrackpadTap,
  LOUPE_HOLD_MS,
  LOUPE_SIZE,
  loupeCropRect,
  loupePlacement,
  normalizedCursorToDesktop,
  TRACKPAD_DOUBLE_TAP_MS,
  TRACKPAD_MOVE_SEND_MS,
  typedCharactersFromInput,
} from "../../mobileTrackpad";
import { useDesktopSession } from "../DesktopSessionContext";

interface PointerSample {
  x: number;
  y: number;
  startedAt: number;
  startX: number;
  startY: number;
}

export function MobileTrackpadDeck({ active }: { active: boolean }) {
  const { snapshot, actions } = useDesktopSession();
  const deckRef = useRef<HTMLDivElement>(null);
  const padRef = useRef<HTMLDivElement>(null);
  const loupeRef = useRef<HTMLCanvasElement>(null);
  const keyboardRef = useRef<HTMLInputElement>(null);
  const cursorRef = useRef({ nx: 0.5, ny: 0.5 });
  const pointersRef = useRef(new Map<number, PointerSample>());
  const lastTapAtRef = useRef(0);
  const lastMoveSentRef = useRef(0);
  const lastTwoFingerYRef = useRef<number | null>(null);
  const twoFingerRef = useRef(false);
  const wheelScalerRef = useRef(createWheelScaler());
  const loupeUntilRef = useRef(0);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [magnify, setMagnify] = useState(false);
  const [loupeVisible, setLoupeVisible] = useState(false);
  const [loupeStyle, setLoupeStyle] = useState({ left: 8, top: 8 });
  const [cursorDot, setCursorDot] = useState<{ left: number; top: number } | null>(null);

  const webrtcReady = snapshot.engine === "webrtc" && (snapshot.live || snapshot.status === "Live" || snapshot.status === "Stalled");
  const controlEnabled = webrtcReady && !snapshot.viewOnly;

  const canvasEl = () => snapshot.canvas ?? document.querySelector<HTMLCanvasElement>(".mobile-desktop-embed canvas");

  const desktopPoint = () => {
    const canvas = canvasEl();
    if (!canvas) return null;
    return normalizedCursorToDesktop({
      nx: cursorRef.current.nx,
      ny: cursorRef.current.ny,
      canvas,
      monitors: snapshot.monitors,
      activeMonitor: snapshot.monitor,
      layout: snapshot.layout,
    });
  };

  const sendMouse = () => {
    const point = desktopPoint();
    if (!point || !controlEnabled) return;
    actions?.sendRemote({ type: "mouse", x: point.x, y: point.y });
  };

  const sendClick = (button: number, count = 1) => {
    if (!controlEnabled) return;
    sendMouse();
    for (let i = 0; i < count; i += 1) {
      actions?.sendRemote({ type: "button", button, down: true });
      actions?.sendRemote({ type: "button", button, down: false });
    }
  };

  const sendKey = (key: string) => {
    if (!controlEnabled) return;
    actions?.sendRemote({ type: "key", key, down: true });
    actions?.sendRemote({ type: "key", key, down: false });
  };

  const revealLoupe = () => {
    loupeUntilRef.current = Date.now() + LOUPE_HOLD_MS;
    setLoupeVisible(true);
  };

  const refreshOverlay = () => {
    const canvas = canvasEl();
    const deck = deckRef.current;
    if (!canvas || !deck) {
      setCursorDot(null);
      return;
    }
    const point = cursorOverlayPoint({
      nx: cursorRef.current.nx,
      ny: cursorRef.current.ny,
      canvasRect: canvas.getBoundingClientRect(),
      sourceWidth: canvas.width || 1,
      sourceHeight: canvas.height || 1,
      containerRect: deck.getBoundingClientRect(),
    });
    setCursorDot(point);
    if (point) {
      const deckRect = deck.getBoundingClientRect();
      setLoupeStyle(
        loupePlacement({
          cursorX: point.left,
          cursorY: point.top,
          viewportWidth: deckRect.width,
          viewportHeight: Math.max(deckRect.height, 180),
        }),
      );
    }
  };

  useEffect(() => {
    if (!active) return;
    let frame = 0;
    const tick = () => {
      refreshOverlay();
      if (magnify && (loupeVisible || Date.now() < loupeUntilRef.current)) {
        const canvas = canvasEl();
        const loupe = loupeRef.current;
        if (canvas && loupe && canvas.width > 0 && canvas.height > 0) {
          const crop = loupeCropRect(canvas.width, canvas.height, cursorRef.current.nx, cursorRef.current.ny);
          const ctx = loupe.getContext("2d");
          if (ctx) {
            ctx.imageSmoothingEnabled = false;
            ctx.clearRect(0, 0, LOUPE_SIZE, LOUPE_SIZE);
            ctx.drawImage(canvas, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, LOUPE_SIZE, LOUPE_SIZE);
            ctx.strokeStyle = "rgba(255,255,255,0.92)";
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(LOUPE_SIZE / 2, LOUPE_SIZE / 2 - 8);
            ctx.lineTo(LOUPE_SIZE / 2, LOUPE_SIZE / 2 + 8);
            ctx.moveTo(LOUPE_SIZE / 2 - 8, LOUPE_SIZE / 2);
            ctx.lineTo(LOUPE_SIZE / 2 + 8, LOUPE_SIZE / 2);
            ctx.stroke();
          }
        }
        if (Date.now() >= loupeUntilRef.current && pointersRef.current.size === 0) setLoupeVisible(false);
      }
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [active, loupeVisible, magnify, snapshot.canvas, snapshot.layout, snapshot.monitor, snapshot.monitors]);

  const moveCursor = (dx: number, dy: number) => {
    const canvas = canvasEl();
    const rect = canvas?.getBoundingClientRect();
    const next = applyTrackpadDelta(
      cursorRef.current,
      dx,
      dy,
      rect?.width || padRef.current?.clientWidth || 1,
      rect?.height || padRef.current?.clientHeight || 1,
    );
    cursorRef.current = next;
    const now = Date.now();
    if (now - lastMoveSentRef.current >= TRACKPAD_MOVE_SEND_MS) {
      lastMoveSentRef.current = now;
      sendMouse();
    }
    if (magnify) revealLoupe();
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!webrtcReady) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    pointersRef.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
      startedAt: Date.now(),
      startX: event.clientX,
      startY: event.clientY,
    });
    if (pointersRef.current.size >= 2) {
      twoFingerRef.current = true;
      const points = [...pointersRef.current.values()];
      lastTwoFingerYRef.current = (points[0]!.y + points[1]!.y) / 2;
    }
    if (magnify) revealLoupe();
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = pointersRef.current.get(event.pointerId);
    if (!current) return;
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    current.x = event.clientX;
    current.y = event.clientY;
    if (pointersRef.current.size >= 2) {
      if (Math.hypot(event.clientX - current.startX, event.clientY - current.startY) > 10) twoFingerRef.current = false;
      const points = [...pointersRef.current.values()];
      const midY = (points[0]!.y + points[1]!.y) / 2;
      if (lastTwoFingerYRef.current != null && controlEnabled) {
        const delta = wheelScalerRef.current.consume(midY - lastTwoFingerYRef.current, 0);
        if (delta !== 0) {
          sendMouse();
          actions?.sendRemote({ type: "wheel", delta });
        }
      }
      lastTwoFingerYRef.current = midY;
      if (magnify) revealLoupe();
      return;
    }
    moveCursor(dx, dy);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = pointersRef.current.get(event.pointerId);
    pointersRef.current.delete(event.pointerId);
    if (!current) return;
    const elapsedMs = Date.now() - current.startedAt;
    const dx = event.clientX - current.startX;
    const dy = event.clientY - current.startY;
    const tap = isTrackpadTap({ dx, dy, elapsedMs });
    if (pointersRef.current.size === 0) lastTwoFingerYRef.current = null;

    if (controlEnabled && tap && twoFingerRef.current && pointersRef.current.size <= 1) {
      sendClick(2, 1);
      twoFingerRef.current = false;
      if (magnify) revealLoupe();
      return;
    }
    if (pointersRef.current.size > 0) return;
    twoFingerRef.current = false;
    if (controlEnabled && tap) {
      const now = Date.now();
      if (now - lastTapAtRef.current <= TRACKPAD_DOUBLE_TAP_MS) {
        sendClick(0, 2);
        lastTapAtRef.current = 0;
      } else {
        sendClick(0, 1);
        lastTapAtRef.current = now;
      }
    }
    if (magnify) revealLoupe();
  };

  const toggleKeyboard = () => {
    if (keyboardOpen) {
      keyboardRef.current?.blur();
      setKeyboardOpen(false);
      return;
    }
    setKeyboardOpen(true);
    window.setTimeout(() => keyboardRef.current?.focus(), 0);
  };

  return (
    <div ref={deckRef} className="mobile-trackpad-deck">
      <div className="mobile-rd-controls">
        <button className={`btn ${keyboardOpen ? "btn-accent" : ""}`} onClick={toggleKeyboard}>
          Keyboard
        </button>
        <button className={`btn ${magnify ? "btn-accent" : ""}`} onClick={() => setMagnify((prev) => !prev)}>
          Magnify
        </button>
        <button className="btn" disabled={!controlEnabled} onClick={() => sendClick(0, 1)}>
          Left Click
        </button>
        <button className="btn" disabled={!controlEnabled} onClick={() => sendClick(2, 1)}>
          Right Click
        </button>
      </div>

      <input
        ref={keyboardRef}
        className="mobile-hidden-keyboard"
        type="text"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        onInput={(event) => {
          const target = event.currentTarget;
          const typed = typedCharactersFromInput("", target.value);
          target.value = "";
          for (const char of typed) sendKey(char);
        }}
        onKeyDown={(event) => {
          if (!isForwardedControlKey(event.key)) return;
          event.preventDefault();
          sendKey(event.key);
        }}
        onBlur={() => setKeyboardOpen(false)}
      />

      <div
        ref={padRef}
        className={`mobile-trackpad ${webrtcReady ? "" : "is-disabled"}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <div className="mobile-trackpad-label">Trackpad</div>
        {!webrtcReady ? <div className="mobile-trackpad-hint">Connect WebRTC to use the trackpad.</div> : null}
        {webrtcReady && snapshot.viewOnly ? (
          <button
            className="mobile-enable-control"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              actions?.setViewOnly(false);
            }}
          >
            Enable Control
          </button>
        ) : null}
      </div>

      {cursorDot && webrtcReady ? <div className="mobile-cursor-dot" style={{ left: cursorDot.left, top: cursorDot.top }} /> : null}

      {magnify && loupeVisible ? (
        <canvas ref={loupeRef} className="mobile-loupe" width={LOUPE_SIZE} height={LOUPE_SIZE} style={{ left: loupeStyle.left, top: loupeStyle.top }} />
      ) : null}
    </div>
  );
}
