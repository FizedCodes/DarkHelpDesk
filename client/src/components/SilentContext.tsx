import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "../api";
import type { AppSettings } from "../types";

interface SilentContextValue {
  silentMode: boolean;
  setSilentMode: (enabled: boolean) => Promise<void>;
  toggleSilent: () => Promise<void>;
}

const SilentContext = createContext<SilentContextValue | null>(null);

export function SilentProvider({ children }: { children: ReactNode }) {
  const [silentMode, setSilentModeState] = useState(true);

  useEffect(() => {
    void api<AppSettings>("/api/settings")
      .then((settings) => {
        setSilentModeState(settings.silentMode !== false);
      })
      .catch(() => undefined);
  }, []);

  const setSilentMode = useCallback(async (enabled: boolean) => {
    setSilentModeState(enabled);
    const data = await api<{ silentMode: boolean }>("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ silentMode: enabled }),
    });
    setSilentModeState(data.silentMode !== false);
  }, []);

  const toggleSilent = useCallback(async () => {
    await setSilentMode(!silentMode);
  }, [setSilentMode, silentMode]);

  const value = useMemo(
    () => ({ silentMode, setSilentMode, toggleSilent }),
    [silentMode, setSilentMode, toggleSilent],
  );

  return <SilentContext.Provider value={value}>{children}</SilentContext.Provider>;
}

export function useSilent(): SilentContextValue {
  const value = useContext(SilentContext);
  if (!value) throw new Error("useSilent must be used within SilentProvider");
  return value;
}
