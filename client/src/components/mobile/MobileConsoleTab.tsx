import { useEffect, useState } from "react";
import { openEventSource } from "../../api";
import {
  mobileConsoleModeFromLocation,
  readMobileConsoleMode,
  writeMobileConsoleMode,
} from "../../mobileShell";
import { TOOLS_DOCK_MODES, toolsDockShowsConsole, toolsDockShowsLogs, type ToolsDockMode } from "../../toolsDock";
import type { FriendHost } from "../../types";
import { LogView } from "../LogView";
import { TerminalPane } from "../TerminalPane";

export function MobileConsoleTab({
  host,
  pathname,
  search,
}: {
  host: FriendHost;
  pathname: string;
  search: string;
}) {
  const [mode, setMode] = useState<ToolsDockMode>(() => mobileConsoleModeFromLocation(pathname, search, readMobileConsoleMode()));
  const [runThisNonce, setRunThisNonce] = useState(0);
  const [lines, setLines] = useState<string[]>([]);

  useEffect(() => {
    setMode(mobileConsoleModeFromLocation(pathname, search, readMobileConsoleMode()));
  }, [pathname, search]);

  useEffect(() => {
    const source = openEventSource("/api/logs/live/stream", (line) => {
      setLines((prev) => [...prev.slice(-2000), line]);
    });
    return () => source.close();
  }, []);

  const showConsole = toolsDockShowsConsole(mode);
  const showLogs = toolsDockShowsLogs(mode);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="tools-dock-modes" role="tablist" aria-label="Console and Live Logs mode">
          {TOOLS_DOCK_MODES.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={mode === item.id}
              className={mode === item.id ? "tools-dock-mode-active" : ""}
              onClick={() => {
                setMode(item.id);
                writeMobileConsoleMode(item.id);
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
        <button className="btn text-xs" onClick={() => setRunThisNonce((value) => value + 1)}>
          Run This
        </button>
      </div>
      <div className={`mobile-console-body ${mode === "both" ? "mobile-console-split" : ""}`}>
        {showConsole ? (
          <div className="mobile-console-pane">
            <TerminalPane host={host} fill runThisNonce={runThisNonce} hideRunThisButton />
          </div>
        ) : null}
        {showLogs ? (
          <div className="mobile-console-pane">
            <LogView lines={lines} className="h-full" />
          </div>
        ) : null}
      </div>
    </div>
  );
}
