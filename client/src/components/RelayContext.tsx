import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "../api";
import type { AppSettings, RelayModePref } from "../types";

interface RelayContextValue {
  relayMode: RelayModePref;
  relayEnabled: boolean;
  setRelayMode: (mode: RelayModePref) => Promise<void>;
  toggleRelay: () => Promise<void>;
}

const RelayContext = createContext<RelayContextValue | null>(null);
const STORAGE_KEY = "dhd.relayMode";

function readStoredMode(): RelayModePref | null {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw === "on") return "on";
  if (raw === "off" || raw === "auto") return "off";
  return null;
}

export function RelayProvider({ children }: { children: ReactNode }) {
  const [relayMode, setRelayModeState] = useState<RelayModePref>(() => readStoredMode() ?? "off");

  useEffect(() => {
    void api<AppSettings>("/api/settings")
      .then((settings) => {
        const stored = readStoredMode();
        const next = stored ?? (settings.relayMode === "on" ? "on" : "off");
        setRelayModeState(next);
        if (stored && stored !== settings.relayMode) {
          void api("/api/settings/relay-mode", { method: "PUT", body: JSON.stringify({ relayMode: stored }) });
        }
      })
      .catch(() => undefined);
  }, []);

  const setRelayMode = useCallback(async (mode: RelayModePref) => {
    const next = mode === "on" ? "on" : "off";
    setRelayModeState(next);
    localStorage.setItem(STORAGE_KEY, next);
    await api("/api/settings/relay-mode", { method: "PUT", body: JSON.stringify({ relayMode: next }) });
  }, []);

  const relayEnabled = relayMode === "on";

  const toggleRelay = useCallback(async () => {
    await setRelayMode(relayEnabled ? "off" : "on");
  }, [relayEnabled, setRelayMode]);

  const value = useMemo(
    () => ({ relayMode, relayEnabled, setRelayMode, toggleRelay }),
    [relayMode, relayEnabled, setRelayMode, toggleRelay],
  );

  return <RelayContext.Provider value={value}>{children}</RelayContext.Provider>;
}

export function useRelay(): RelayContextValue {
  const value = useContext(RelayContext);
  if (!value) throw new Error("useRelay must be used within RelayProvider");
  return value;
}
