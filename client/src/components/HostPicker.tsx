import type { FriendHost } from "../types";
import { useHosts } from "./HostContext";

export function useHostPicker() {
  const { visibleHosts, selected, setHost } = useHosts();
  return { hosts: visibleHosts, selected, setHost };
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
    <select className="input max-w-xs" value={selected?.id ?? ""} onChange={(e) => onChange(e.target.value)} aria-label="Client PC">
      {hosts.map((host) => (
        <option key={host.id} value={host.id}>
          {host.name} ({host.hostname})
        </option>
      ))}
    </select>
  );
}
