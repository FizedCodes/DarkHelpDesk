import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { openEventSource } from "../api";
import { featureFlags } from "../featureFlags";
import {
  FLOAT_CONSOLE_HEADER_HEIGHT,
  isConsoleInputTarget,
  moveFloatConsoleRect,
  readFloatConsoleRect,
  resizeFloatConsoleRect,
  visibleFloatConsoleRect,
  writeFloatConsoleRect,
  type FloatConsoleEdge,
  type FloatConsoleRect,
} from "../floatConsole";
import {
  clampDockHeight,
  clampDockSplit,
  TOOLS_DOCK_MODES,
  TOOLS_DOCK_SPLIT_DEFAULT,
  toolsDockShowsConsole,
  toolsDockShowsLogs,
} from "../toolsDock";
import { useHosts } from "./HostContext";
import { LogView } from "./LogView";
import { TerminalPane } from "./TerminalPane";
import { useToolsDock } from "./ToolsDockContext";

export type LogCorner = "bottom-right" | "bottom-left" | "top-right" | "top-left";

const CORNER_KEY = "dhd-log-corner";
const RESIZE_EDGES: FloatConsoleEdge[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];

export function loadLogCorner(): LogCorner {
  const value = localStorage.getItem(CORNER_KEY);
  if (value === "bottom-left" || value === "top-right" || value === "top-left" || value === "bottom-right") return value;
  return "bottom-right";
}

export function saveLogCorner(corner: LogCorner): void {
  localStorage.setItem(CORNER_KEY, corner);
}

function viewportSize() {
  return { width: window.innerWidth, height: window.innerHeight };
}

export function LogDrawer() {
  const { selected } = useHosts();
  const { open, mode, heightRatio, toggleDock, closeDock, setMode, setHeightRatio } = useToolsDock();
  const [lines, setLines] = useState<string[]>([]);
  const [corner, setCorner] = useState<LogCorner>(() => loadLogCorner());
  const [splitRatio, setSplitRatio] = useState(TOOLS_DOCK_SPLIT_DEFAULT);
  const [floatRect, setFloatRect] = useState<FloatConsoleRect>(() =>
    typeof window === "undefined" ? { x: 24, y: 80, width: 640, height: 420, minimized: false } : readFloatConsoleRect(viewportSize()),
  );
  const splitDragRef = useRef(false);
  const splitBoxRef = useRef<HTMLDivElement>(null);
  const heightDragRef = useRef(false);
  const floatDragRef = useRef<{ kind: "move" | FloatConsoleEdge; x: number; y: number; rect: FloatConsoleRect } | null>(null);
  const floatConsole = featureFlags().floatConsole;

  useEffect(() => {
    const onStorage = () => setCorner(loadLogCorner());
    window.addEventListener("storage", onStorage);
    window.addEventListener("dhd-log-corner", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("dhd-log-corner", onStorage);
    };
  }, []);

  useEffect(() => {
    const source = openEventSource("/api/logs/live/stream", (line) => {
      setLines((prev) => [...prev.slice(-2000), line]);
    });
    return () => source.close();
  }, []);

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      if (heightDragRef.current) {
        const next = (window.innerHeight - event.clientY - 68) / Math.max(1, window.innerHeight);
        setHeightRatio(clampDockHeight(next));
      }
      if (splitDragRef.current && splitBoxRef.current) {
        const rect = splitBoxRef.current.getBoundingClientRect();
        setSplitRatio(clampDockSplit((event.clientX - rect.left) / Math.max(1, rect.width)));
      }
      const drag = floatDragRef.current;
      if (drag) {
        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;
        const next =
          drag.kind === "move"
            ? moveFloatConsoleRect(drag.rect, dx, dy, viewportSize())
            : resizeFloatConsoleRect(drag.rect, drag.kind, dx, dy, viewportSize());
        setFloatRect(next);
      }
    };
    const onUp = () => {
      heightDragRef.current = false;
      splitDragRef.current = false;
      if (floatDragRef.current) {
        floatDragRef.current = null;
        setFloatRect((prev) => writeFloatConsoleRect(prev, viewportSize()));
      }
    };
    const onResize = () => {
      setFloatRect((prev) => writeFloatConsoleRect(prev, viewportSize()));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("resize", onResize);
    };
  }, [setHeightRatio]);

  const position =
    corner === "bottom-left"
      ? "bottom-4 left-4"
      : corner === "top-right"
        ? "top-20 right-4"
        : corner === "top-left"
          ? "top-20 left-4"
          : "bottom-4 right-4";

  const showConsole = toolsDockShowsConsole(mode);
  const showLogs = toolsDockShowsLogs(mode);
  const split = mode === "both";
  const visible = visibleFloatConsoleRect(floatRect, typeof window === "undefined" ? { width: 1280, height: 800 } : viewportSize());

  const persistFloat = (next: FloatConsoleRect) => {
    setFloatRect(writeFloatConsoleRect(next, viewportSize()));
  };

  const startFloatDrag = (kind: "move" | FloatConsoleEdge, event: ReactPointerEvent<HTMLElement>) => {
    if (!floatConsole) return;
    if (kind === "move" && isConsoleChromeControl(event.target)) return;
    event.preventDefault();
    floatDragRef.current = { kind, x: event.clientX, y: event.clientY, rect: floatRect };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const header = (
    <div
      className={`mb-2 flex flex-wrap items-center justify-between gap-2 ${floatConsole ? "log-float-header" : ""}`}
      onPointerDown={floatConsole ? (event) => startFloatDrag("move", event) : undefined}
    >
      <div className="text-sm font-semibold">Console & Live Logs</div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="tools-dock-modes" role="tablist" aria-label="Console and Live Logs mode">
          {TOOLS_DOCK_MODES.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={mode === item.id}
              className={mode === item.id ? "tools-dock-mode-active" : ""}
              onClick={() => setMode(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        {floatConsole ? (
          <button
            className="btn text-xs"
            onClick={() => persistFloat({ ...floatRect, minimized: !floatRect.minimized })}
          >
            {floatRect.minimized ? "Restore" : "Minimize"}
          </button>
        ) : null}
        <button className="btn text-xs" onClick={closeDock}>
          Close
        </button>
      </div>
    </div>
  );

  const body = (
    <div
      ref={splitBoxRef}
      className={`tools-dock-body ${split ? "tools-dock-split" : ""} ${floatConsole && floatRect.minimized ? "hidden" : ""}`}
      onPointerMove={(event) => {
        if (!splitDragRef.current || !splitBoxRef.current) return;
        const rect = splitBoxRef.current.getBoundingClientRect();
        setSplitRatio(clampDockSplit((event.clientX - rect.left) / Math.max(1, rect.width)));
      }}
      onPointerUp={() => {
        splitDragRef.current = false;
      }}
    >
      {showConsole ? (
        <div className="tools-dock-pane" style={split ? { flex: `${splitRatio} 1 0` } : undefined}>
          {selected ? (
            <TerminalPane host={selected} fill />
          ) : (
            <div className="panel flex h-full items-center justify-center p-6 text-[var(--muted)]">Add a PC to open a console.</div>
          )}
        </div>
      ) : null}
      {split ? (
        <button
          type="button"
          className="side-split-handle"
          aria-label="Resize Console and Live Logs split"
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
            splitDragRef.current = true;
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onDoubleClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setSplitRatio(TOOLS_DOCK_SPLIT_DEFAULT);
          }}
        />
      ) : null}
      {showLogs ? (
        <div className="tools-dock-pane" style={split ? { flex: `${1 - splitRatio} 1 0` } : undefined}>
          <LogView lines={lines} className="h-full" />
        </div>
      ) : null}
    </div>
  );

  return (
    <>
      <button
        className={`log-fab ${position}`}
        onClick={toggleDock}
        title="Toggle Console & Live Logs"
        aria-label="Toggle Console & Live Logs"
      >
        {open ? "▾" : "▴"}
      </button>
      {open ? (
        floatConsole ? (
          <FloatPanel
            rect={visible}
            minimized={floatRect.minimized}
            onResizeStart={startFloatDrag}
            onKeyGuard={(event) => {
              event.stopPropagation();
            }}
          >
            {header}
            {body}
          </FloatPanel>
        ) : (
          <div className="log-drawer panel" style={{ height: `${Math.round(heightRatio * 100)}vh` }}>
            <button
              type="button"
              className="tools-dock-resize"
              aria-label="Resize Console and Live Logs dock"
              onPointerDown={(event) => {
                event.preventDefault();
                heightDragRef.current = true;
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
            />
            {header}
            {body}
          </div>
        )
      ) : null}
    </>
  );
}

function isConsoleChromeControl(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && Boolean(target.closest("button, input, select, textarea, a, .tools-dock-modes"));
}

function FloatPanel({
  rect,
  minimized,
  onResizeStart,
  onKeyGuard,
  children,
}: {
  rect: FloatConsoleRect;
  minimized: boolean;
  onResizeStart: (edge: FloatConsoleEdge, event: ReactPointerEvent<HTMLElement>) => void;
  onKeyGuard: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  children: ReactNode;
}) {
  return (
    <div
      className={`log-float panel ${minimized ? "is-minimized" : ""}`}
      style={{ left: rect.x, top: rect.y, width: rect.width, height: minimized ? FLOAT_CONSOLE_HEADER_HEIGHT : rect.height }}
      onKeyDown={onKeyGuard}
      onKeyUp={onKeyGuard}
      onPointerDown={(event) => {
        if (isConsoleInputTarget(event.target) && event.target instanceof HTMLElement && event.target.closest(".xterm, .terminal-pane")) {
          const helper = event.currentTarget.querySelector<HTMLElement>(".xterm-helper-textarea");
          helper?.focus();
        }
      }}
    >
      {children}
      {minimized
        ? null
        : RESIZE_EDGES.map((edge) => (
            <button
              key={edge}
              type="button"
              className={`log-float-resize log-float-resize-${edge}`}
              aria-label={`Resize Console and Live Logs ${edge}`}
              onPointerDown={(event) => {
                event.stopPropagation();
                onResizeStart(edge, event);
              }}
            />
          ))}
    </div>
  );
}
