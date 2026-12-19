import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import { TerminalPane } from "../components/TerminalPane";
import type { FriendHost } from "../types";

export function ConsolePage() {
  const [params, setParams] = useSearchParams();
  const [hosts, setHosts] = useState<FriendHost[]>([]);
  const selectedId = params.get("host") ?? "";
  const selected = hosts.find((host) => host.id === selectedId) ?? hosts[0];

  useEffect(() => {
    const load = () => void api<{ hosts: FriendHost[] }>("/api/hosts").then((data) => setHosts(data.hosts));
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!selectedId && hosts[0]) {
      setParams({ host: hosts[0].id }, { replace: true });
    }
  }, [hosts, selectedId, setParams]);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">SSH Console</h1>
          <p className="text-sm text-[var(--muted)]">Interactive browser shell over the selected SSH route.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {selected?.status?.activeRouteLabel ? <span className="badge">via {selected.status.activeRouteLabel}</span> : null}
        <select
          className="input max-w-xs"
          value={selected?.id ?? ""}
          onChange={(e) => setParams({ host: e.target.value })}
        >
          {hosts.map((host) => (
            <option key={host.id} value={host.id}>
              {host.name} ({host.hostname})
            </option>
          ))}
        </select>
        </div>
      </div>
      {selected ? <TerminalPane host={selected} /> : <div className="panel p-6 text-[var(--muted)]">Add a friend PC to open a console.</div>}
    </div>
  );
}
