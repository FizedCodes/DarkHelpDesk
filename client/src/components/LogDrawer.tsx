import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { openEventSource } from "../api";
import { LogView } from "./LogView";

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
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<string[]>([]);
  const [corner, setCorner] = useState<LogCorner>(() => loadLogCorner());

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

  const position =
    corner === "bottom-left"
      ? "bottom-4 left-4"
      : corner === "top-right"
        ? "top-20 right-4"
        : corner === "top-left"
          ? "top-20 left-4"
          : "bottom-4 right-4";

  return (
    <>
      <button
        className={`log-fab ${position}`}
        onClick={() => setOpen((prev) => !prev)}
        title={open ? "Hide live logs" : "Show live logs"}
        aria-label="Toggle live logs"
      >
        {open ? "▾" : "▴"}
      </button>
      {open ? (
        <div className="log-drawer panel">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="text-sm font-semibold">Live Logs</div>
            <div className="flex gap-2">
              <Link className="btn text-xs" to="/logs">
                Open page
              </Link>
              <button className="btn text-xs" onClick={() => setOpen(false)}>
                Close
              </button>
            </div>
          </div>
          <LogView lines={lines} className="h-[38vh]" />
        </div>
      ) : null}
    </>
  );
}
