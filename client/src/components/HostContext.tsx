import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import { readStoredHostId, writeStoredHostId } from "../hostQuery";
import type { FriendHost } from "../types";

interface HostContextValue {
  hosts: FriendHost[];
  visibleHosts: FriendHost[];
  selected: FriendHost | undefined;
  selectedId: string;
  setHost: (id: string) => void;
  reloadHosts: () => Promise<void>;
}

const HostContext = createContext<HostContextValue | null>(null);

export function HostProvider({ children }: { children: ReactNode }) {
  const [params, setParams] = useSearchParams();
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

  useEffect(() => {
    if (!selected) return;
    if (queryHost !== selected.id) {
      writeStoredHostId(selected.id);
      const next = new URLSearchParams(params);
      next.set("host", selected.id);
      setParams(next, { replace: true });
    } else {
      writeStoredHostId(selected.id);
    }
  }, [params, queryHost, selected, setParams]);

  const value = useMemo(
    () => ({
      hosts,
      visibleHosts,
      selected,
      selectedId: selected?.id ?? "",
      setHost,
      reloadHosts,
    }),
    [hosts, reloadHosts, selected, setHost, visibleHosts],
  );

  return <HostContext.Provider value={value}>{children}</HostContext.Provider>;
}

export function useHosts(): HostContextValue {
  const ctx = useContext(HostContext);
  if (!ctx) throw new Error("useHosts must be used within HostProvider");
  return ctx;
}
