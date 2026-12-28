import { useEffect, useRef, useState } from "react";
import { openEventSource } from "../api";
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

export function loadLogCorner(): LogCorner {
  const value = localStorage.getItem(CORNER_KEY);
  if (value === "bottom-left" || value === "top-right" || value === "top-left" || value === "bottom-right") return value;
  return "bottom-right";
}

export function saveLogCorner(corner: LogCorner): void {
  localStorage.setItem(CORNER_KEY, corner);
}

export function LogDrawer() {
  const { selected } = useHosts();
  const { open, mode, heightRatio, toggleDock, closeDock, setMode, setHeightRatio } = useToolsDock();
  const [lines, setLines] = useState<string[]>([]);
  const [corner, setCorner] = useState<LogCorner>(() => loadLogCorner());
  const [splitRatio, setSplitRatio] = useState(TOOLS_DOCK_SPLIT_DEFAULT);
  const splitDragRef = useRef(false);
  const splitBoxRef = useRef<HTMLDivElement>(null);
  const heightDragRef = useRef(false);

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
    };
    const onUp = () => {
      heightDragRef.current = false;
      splitDragRef.current = false;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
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
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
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
              <button className="btn text-xs" onClick={closeDock}>
                Close
              </button>
            </div>
          </div>
          <div
            ref={splitBoxRef}
            className={`tools-dock-body ${split ? "tools-dock-split" : ""}`}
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
              <div
                className="tools-dock-pane"
                style={split ? { flex: `${splitRatio} 1 0` } : undefined}
              >
                {selected ? (
                  <TerminalPane host={selected} fill />
                ) : (
                  <div className="panel flex h-full items-center justify-center p-6 text-[var(--muted)]">
                    Add a PC to open a console.
                  </div>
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
              <div
                className="tools-dock-pane"
                style={split ? { flex: `${1 - splitRatio} 1 0` } : undefined}
              >
                <LogView lines={lines} className="h-full" />
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
