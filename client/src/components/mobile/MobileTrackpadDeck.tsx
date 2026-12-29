import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createWheelScaler } from "../../desktopInput";
import {
  applyTrackpadDelta,
  clickHoldDelayMs,
  cursorOverlayPoint,
  fireTrackpadHaptic,
  isForwardedControlKey,
  isTrackpadTap,
  MAGNIFY_DEFAULT_ZOOM,
  normalizedCursorToDesktop,
  stepMagnifyZoom,
  TRACKPAD_DOUBLE_TAP_MS,
  TRACKPAD_MOVE_SEND_MS,
  typedCharactersFromInput,
  viewportZoomTransform,
} from "../../mobileTrackpad";
import { useDesktopSession } from "../DesktopSessionContext";

interface PointerSample {
  x: number;
  y: number;
  startedAt: number;
  startX: number;
  startY: number;
}

export function MobileTrackpadDeck({
  active,
  landscape = false,
  handedness = "right",
  onSwapHands,
}: {
  active: boolean;
  landscape?: boolean;
  handedness?: "left" | "right";
  onSwapHands?: () => void;
}) {
  const { snapshot, actions } = useDesktopSession();
  const deckRef = useRef<HTMLDivElement>(null);
  const padRef = useRef<HTMLDivElement>(null);
  const keyboardRef = useRef<HTMLInputElement>(null);
  const hapticSwitchRef = useRef<HTMLInputElement>(null);
  const hapticLabelRef = useRef<HTMLLabelElement>(null);
  const cursorDotRef = useRef<HTMLDivElement>(null);
  const cursorRef = useRef({ nx: 0.5, ny: 0.5 });
  const pointersRef = useRef(new Map<number, PointerSample>());
  const lastTapAtRef = useRef(0);
  const lastMoveSentRef = useRef(0);
  const lastTwoFingerYRef = useRef<number | null>(null);
  const twoFingerRef = useRef(false);
  const cancelledRef = useRef(false);
  const wheelScalerRef = useRef(createWheelScaler());
  const magnifyRef = useRef(false);
  const zoomRef = useRef(MAGNIFY_DEFAULT_ZOOM);
  const toastTimerRef = useRef<number | null>(null);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [magnify, setMagnify] = useState(false);
  const [zoom, setZoom] = useState(MAGNIFY_DEFAULT_ZOOM);
  const [pressed, setPressed] = useState(false);
  const [clickToast, setClickToast] = useState<string | null>(null);

  const webrtcReady = snapshot.engine === "webrtc" && (snapshot.live || snapshot.status === "Live" || snapshot.status === "Stalled");
  const controlEnabled = webrtcReady && !snapshot.viewOnly;
  magnifyRef.current = magnify;
  zoomRef.current = zoom;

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

  const haptic = () => {
    fireTrackpadHaptic({
      vibrate: typeof navigator !== "undefined" && typeof navigator.vibrate === "function" ? (pattern) => navigator.vibrate(pattern) : undefined,
      toggleSwitch: () => {
        hapticLabelRef.current?.click();
      },
    });
  };

  const showToast = (label: string) => {
    setClickToast(label);
    if (toastTimerRef.current != null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setClickToast(null), 700);
  };

  const sendClick = (button: number, count = 1) => {
    if (!controlEnabled) return;
    sendMouse();
    haptic();
    showToast(button === 2 ? "Right click" : "Left click");
    const hold = clickHoldDelayMs();
    const fire = (index: number) => {
      actions?.sendRemote({ type: "button", button, down: true });
      window.setTimeout(() => {
        actions?.sendRemote({ type: "button", button, down: false });
        if (index + 1 < count) window.setTimeout(() => fire(index + 1), hold);
      }, hold);
    };
    fire(0);
  };

  const sendKey = (key: string) => {
    if (!controlEnabled) return;
    actions?.sendRemote({ type: "key", key, down: true });
    actions?.sendRemote({ type: "key", key, down: false });
  };

  const applyViewportZoom = () => {
    const stage = document.querySelector<HTMLElement>(".mobile-desktop-zoom-stage");
    const clip = document.querySelector<HTMLElement>(".mobile-desktop-zoom-clip");
    if (!stage) return;
    const rect = clip?.getBoundingClientRect();
    const next = viewportZoomTransform({
      active: magnifyRef.current,
      zoom: zoomRef.current,
      nx: cursorRef.current.nx,
      ny: cursorRef.current.ny,
      viewWidth: rect?.width || stage.clientWidth || 1,
      viewHeight: rect?.height || stage.clientHeight || 1,
    });
    stage.style.transform = next.transform;
    stage.style.transformOrigin = next.transformOrigin;
  };

  const refreshOverlay = () => {
    applyViewportZoom();
    const canvas = canvasEl();
    const deck = deckRef.current;
    const dot = cursorDotRef.current;
    if (!dot) return;
    if (!canvas || !deck || !webrtcReady) {
      dot.style.display = "none";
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
    if (!point) {
      dot.style.display = "none";
      return;
    }
    dot.style.display = "block";
    dot.style.left = `${point.left}px`;
    dot.style.top = `${point.top}px`;
  };

  useEffect(() => {
    if (!active) {
      applyViewportZoom();
      return;
    }
    refreshOverlay();
    const onResize = () => refreshOverlay();
    window.addEventListener("resize", onResize);
    const canvas = canvasEl();
    const observer = canvas ? new ResizeObserver(onResize) : null;
    if (canvas && observer) observer.observe(canvas);
    return () => {
      window.removeEventListener("resize", onResize);
      observer?.disconnect();
    };
    // Overlay is driven by pointer events; this only resyncs after layout changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, magnify, zoom, snapshot.canvas, snapshot.layout, snapshot.monitor, snapshot.monitors, webrtcReady]);

  useEffect(() => {
    const clearPressed = () => setPressed(false);
    window.addEventListener("touchend", clearPressed);
    window.addEventListener("touchcancel", clearPressed);
    window.addEventListener("pointerup", clearPressed);
    window.addEventListener("pointercancel", clearPressed);
    window.addEventListener("blur", clearPressed);
    return () => {
      window.removeEventListener("touchend", clearPressed);
      window.removeEventListener("touchcancel", clearPressed);
      window.removeEventListener("pointerup", clearPressed);
      window.removeEventListener("pointercancel", clearPressed);
      window.removeEventListener("blur", clearPressed);
    };
  }, []);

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
    refreshOverlay();
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!webrtcReady) return;
    event.preventDefault();
    cancelledRef.current = false;
    setPressed(true);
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
    refreshOverlay();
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
      refreshOverlay();
      return;
    }
    moveCursor(dx, dy);
  };

  const finishPointer = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const current = pointersRef.current.get(event.pointerId);
    pointersRef.current.delete(event.pointerId);
    setPressed(false);
    if (!current) return;
    if (cancelled) {
      cancelledRef.current = true;
      twoFingerRef.current = false;
      lastTwoFingerYRef.current = null;
      refreshOverlay();
      return;
    }
    const elapsedMs = Date.now() - current.startedAt;
    const dx = event.clientX - current.startX;
    const dy = event.clientY - current.startY;
    const tap = isTrackpadTap({ dx, dy, elapsedMs });
    if (pointersRef.current.size === 0) lastTwoFingerYRef.current = null;

    if (controlEnabled && tap && twoFingerRef.current && pointersRef.current.size <= 1) {
      sendClick(2, 1);
      twoFingerRef.current = false;
      refreshOverlay();
      return;
    }
    if (pointersRef.current.size > 0) return;
    twoFingerRef.current = false;
    if (controlEnabled && tap && !cancelledRef.current) {
      const now = Date.now();
      if (now - lastTapAtRef.current <= TRACKPAD_DOUBLE_TAP_MS) {
        sendClick(0, 2);
        lastTapAtRef.current = 0;
      } else {
        sendClick(0, 1);
        lastTapAtRef.current = now;
      }
    }
    refreshOverlay();
  };

  const toggleKeyboard = () => {
    if (keyboardOpen) {
      keyboardRef.current?.blur();
      setKeyboardOpen(false);
      return;
    }
    setKeyboardOpen(true);
    keyboardRef.current?.focus({ preventScroll: true });
  };

  const resetMagnify = () => {
    magnifyRef.current = false;
    zoomRef.current = MAGNIFY_DEFAULT_ZOOM;
    setMagnify(false);
    setZoom(MAGNIFY_DEFAULT_ZOOM);
    applyViewportZoom();
  };

  const toggleMagnify = () => {
    setMagnify((prev) => {
      const next = !prev;
      magnifyRef.current = next;
      if (!next) {
        zoomRef.current = MAGNIFY_DEFAULT_ZOOM;
        setZoom(MAGNIFY_DEFAULT_ZOOM);
      }
      return next;
    });
  };

  const bumpZoom = (direction: 1 | -1) => {
    const next = stepMagnifyZoom(zoomRef.current, direction);
    zoomRef.current = next;
    setZoom(next);
    applyViewportZoom();
  };

  const controls = (
    <div className={`mobile-rd-controls ${landscape ? "is-landscape" : ""}`}>
      <button className={`btn mobile-rd-icon-btn ${keyboardOpen ? "btn-accent" : ""}`} onClick={toggleKeyboard} aria-label="Keyboard" title="Keyboard">
        ⌨
      </button>
      <button className={`btn mobile-rd-icon-btn ${magnify ? "btn-accent" : ""}`} onClick={toggleMagnify} aria-label="Magnify" title="Magnify">
        ⊕
      </button>
      {magnify ? (
        <>
          <button className="btn mobile-rd-icon-btn" onClick={() => bumpZoom(-1)} aria-label="Zoom out">
            −
          </button>
          <button className="btn mobile-rd-icon-btn" onClick={() => bumpZoom(1)} aria-label="Zoom in">
            +
          </button>
          <button className="btn mobile-rd-icon-btn" onClick={resetMagnify} aria-label="Reset" title="Reset">
            ↺
          </button>
        </>
      ) : (
        <>
          <button className="btn mobile-rd-icon-btn" disabled={!controlEnabled} onClick={() => sendClick(0, 1)} aria-label="Left Click" title="Left Click">
            L
          </button>
          <button className="btn mobile-rd-icon-btn" disabled={!controlEnabled} onClick={() => sendClick(2, 1)} aria-label="Right Click" title="Right Click">
            R
          </button>
        </>
      )}
      {landscape ? (
        <button className="btn mobile-rd-icon-btn" onClick={onSwapHands} aria-label={handedness === "left" ? "Left hand" : "Right hand"}>
          {handedness === "left" ? "LH" : "RH"}
        </button>
      ) : null}
    </div>
  );

  const pad = (
    <div
      ref={padRef}
      className={`mobile-trackpad ${webrtcReady ? "" : "is-disabled"} ${pressed ? "is-pressed" : ""}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => finishPointer(event, false)}
      onPointerCancel={(event) => finishPointer(event, true)}
    >
      <div className="mobile-trackpad-label">Trackpad</div>
      {!webrtcReady ? <div className="mobile-trackpad-hint">Connect WebRTC to use the trackpad.</div> : null}
      {clickToast ? <div className="mobile-trackpad-toast">{clickToast}</div> : null}
    </div>
  );

  return (
    <div ref={deckRef} className={`mobile-trackpad-deck ${landscape ? `is-landscape hand-${handedness}` : ""}`}>
      {landscape ? (
        <>
          <div className="mobile-landscape-side mobile-landscape-side-pad">{pad}</div>
          <div className="mobile-landscape-side mobile-landscape-side-controls">{controls}</div>
        </>
      ) : (
        <>
          {controls}
          {pad}
        </>
      )}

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

      <input ref={hapticSwitchRef} id="mobile-haptic-switch" className="mobile-haptic-switch" type="checkbox" {...({ switch: "" } as Record<string, string>)} />
      <label ref={hapticLabelRef} className="mobile-haptic-switch" htmlFor="mobile-haptic-switch">
        haptic
      </label>

      <div ref={cursorDotRef} className="mobile-cursor-dot" style={{ display: "none" }} />
    </div>
  );
}
