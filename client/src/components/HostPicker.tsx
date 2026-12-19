import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import type { FriendHost } from "../types";

export function useHostPicker() {
  const [params, setParams] = useSearchParams();
  const [hosts, setHosts] = useState<FriendHost[]>([]);
  const selectedId = params.get("host") ?? "";
  const selected = hosts.find((host) => host.id === selectedId) ?? hosts[0];

  useEffect(() => {
    void api<{ hosts: FriendHost[] }>("/api/hosts").then((data) => setHosts(data.hosts));
  }, []);

  useEffect(() => {
    if (!selectedId && hosts[0]) setParams({ host: hosts[0].id }, { replace: true });
  }, [hosts, selectedId, setParams]);

  return {
    hosts,
    selected,
    setHost: (id: string) => setParams({ host: id }),
  };
}

export function HostPicker({
  hosts,
  selected,
  onChange,
}: {
  hosts: FriendHost[];
  selected?: FriendHost;
  onChange: (id: string) => void;
}) {
  return (
    <select className="input max-w-xs" value={selected?.id ?? ""} onChange={(e) => onChange(e.target.value)}>
      {hosts.map((host) => (
        <option key={host.id} value={host.id}>
          {host.name} ({host.hostname})
        </option>
      ))}
    </select>
  );
}
