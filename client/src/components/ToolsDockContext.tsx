import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  consumePendingToolsDock,
  peekPendingToolsDock,
  readToolsDockHeight,
  readToolsDockMode,
  readToolsDockOpen,
  writeToolsDockHeight,
  writeToolsDockMode,
  writeToolsDockOpen,
  type ToolsDockMode,
} from "../toolsDock";

interface ToolsDockContextValue {
  open: boolean;
  mode: ToolsDockMode;
  heightRatio: number;
  openDock: (mode?: ToolsDockMode) => void;
  closeDock: () => void;
  toggleDock: () => void;
  setMode: (mode: ToolsDockMode) => void;
  setHeightRatio: (ratio: number) => void;
}

const ToolsDockContext = createContext<ToolsDockContextValue | null>(null);

export function ToolsDockProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(() => peekPendingToolsDock() !== null || readToolsDockOpen());
  const [mode, setModeState] = useState<ToolsDockMode>(() => peekPendingToolsDock() ?? readToolsDockMode());
  const [heightRatio, setHeightRatioState] = useState(() => readToolsDockHeight());

  useEffect(() => {
    const pending = consumePendingToolsDock();
    if (!pending) return;
    setModeState(pending);
    writeToolsDockMode(pending);
    setOpen(true);
    writeToolsDockOpen(true);
  }, []);

  const setMode = useCallback((next: ToolsDockMode) => {
    setModeState(next);
    writeToolsDockMode(next);
  }, []);

  const setHeightRatio = useCallback((ratio: number) => {
    setHeightRatioState(writeToolsDockHeight(ratio));
  }, []);

  const openDock = useCallback(
    (next?: ToolsDockMode) => {
      if (next) setMode(next);
      setOpen(true);
      writeToolsDockOpen(true);
    },
    [setMode],
  );

  const closeDock = useCallback(() => {
    setOpen(false);
    writeToolsDockOpen(false);
  }, []);

  const toggleDock = useCallback(() => {
    setOpen((prev) => {
      const next = !prev;
      writeToolsDockOpen(next);
      return next;
    });
  }, []);

  const value = useMemo(
    () => ({ open, mode, heightRatio, openDock, closeDock, toggleDock, setMode, setHeightRatio }),
    [closeDock, heightRatio, mode, open, openDock, setHeightRatio, setMode, toggleDock],
  );

  return <ToolsDockContext.Provider value={value}>{children}</ToolsDockContext.Provider>;
}

export function useToolsDock(): ToolsDockContextValue {
  const ctx = useContext(ToolsDockContext);
  if (!ctx) throw new Error("useToolsDock must be used within ToolsDockProvider");
  return ctx;
}
