import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { readStoredHostId, writeStoredHostId } from "../hostQuery";
import { readQueryTab, shouldAutoWriteHostQuery } from "../mobileShell";
import type { FriendHost } from "../types";
import { useMobileShell } from "./useMobileShell";

interface HostContextValue {
  hosts: FriendHost[];
  visibleHosts: FriendHost[];
  selected: FriendHost | undefined;
  selectedId: string;
  setHost: (id: string) => void;
  clearHostQuery: () => void;
  reloadHosts: () => Promise<void>;
}

const HostContext = createContext<HostContextValue | null>(null);

export function HostProvider({ children }: { children: ReactNode }) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const mobile = useMobileShell();
  const [hosts, setHosts] = useState<FriendHost[]>([]);
  const queryHost = params.get("host") ?? "";
  const storedHost = readStoredHostId();
  const selectedId = queryHost || storedHost;
  const visibleHosts = useMemo(() => hosts.filter((host) => !host.hidden), [hosts]);
  const selected = visibleHosts.find((host) => host.id === selectedId) ?? visibleHosts[0];

  const reloadHosts = useCallback(async () => {
    const data = await api<{ hosts: FriendHost[] }>("/api/hosts");
    setHosts(data.hosts);
  }, []);

  useEffect(() => {
    void reloadHosts().catch(() => undefined);
    const timer = window.setInterval(() => {
      void reloadHosts().catch(() => undefined);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [reloadHosts]);

  const setHost = useCallback(
    (id: string) => {
      writeStoredHostId(id);
      const next = new URLSearchParams(params);
      if (id) next.set("host", id);
      else next.delete("host");
      setParams(next, { replace: true });
    },
    [params, setParams],
  );

  const clearHostQuery = useCallback(() => {
    const next = new URLSearchParams(params);
    next.delete("host");
    next.delete("tab");
    next.delete("consoleMode");
    setParams(next, { replace: true });
  }, [params, setParams]);

  useEffect(() => {
    if (!selected) return;
    if (!shouldAutoWriteHostQuery({ mobile, pathname: location.pathname, queryHost, queryTab: readQueryTab(location.search) })) {
      return;
    }
    if (queryHost !== selected.id) {
      writeStoredHostId(selected.id);
      const next = new URLSearchParams(params);
      next.set("host", selected.id);
      setParams(next, { replace: true });
    } else {
      writeStoredHostId(selected.id);
    }
  }, [location.pathname, mobile, params, queryHost, selected, setParams]);

  const value = useMemo(
    () => ({
      hosts,
      visibleHosts,
      selected,
      selectedId: selected?.id ?? "",
      setHost,
      clearHostQuery,
      reloadHosts,
    }),
    [clearHostQuery, hosts, reloadHosts, selected, setHost, visibleHosts],
  );

  return <HostContext.Provider value={value}>{children}</HostContext.Provider>;
}

export function useHosts(): HostContextValue {
  const ctx = useContext(HostContext);
  if (!ctx) throw new Error("useHosts must be used within HostProvider");
  return ctx;
}
