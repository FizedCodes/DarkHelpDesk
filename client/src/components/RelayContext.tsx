import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "../api";
import type { AppSettings, RelayModePref, SshRouteMode } from "../types";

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
  return raw === "auto" || raw === "on" || raw === "off" ? raw : null;
}

export function resolveRelayEnabled(mode: RelayModePref, sshRoute: SshRouteMode): boolean {
  if (mode === "on") return true;
  if (mode === "off") return false;
  return sshRoute === "grokbot";
}

export function RelayProvider({ sshRoute, children }: { sshRoute: SshRouteMode; children: ReactNode }) {
  const [relayMode, setRelayModeState] = useState<RelayModePref>(() => readStoredMode() ?? "auto");

  useEffect(() => {
    void api<AppSettings>("/api/settings")
      .then((settings) => {
        const stored = readStoredMode();
        const next = stored ?? settings.relayMode ?? "auto";
        setRelayModeState(next);
        if (stored && stored !== settings.relayMode) {
          void api("/api/settings/relay-mode", { method: "PUT", body: JSON.stringify({ relayMode: stored }) });
        }
      })
      .catch(() => undefined);
  }, []);

  const setRelayMode = useCallback(async (mode: RelayModePref) => {
    setRelayModeState(mode);
    localStorage.setItem(STORAGE_KEY, mode);
    await api("/api/settings/relay-mode", { method: "PUT", body: JSON.stringify({ relayMode: mode }) });
  }, []);

  const relayEnabled = resolveRelayEnabled(relayMode, sshRoute);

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
