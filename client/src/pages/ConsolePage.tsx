import { TerminalPane } from "../components/TerminalPane";
import { useHostPicker } from "../components/HostPicker";

export function ConsolePage() {
  const { selected } = useHostPicker();

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">SSH Console</h1>
          <p className="text-sm text-[var(--muted)]">Interactive browser shell over the selected SSH route.</p>
        </div>
        {selected?.status?.activeRouteLabel ? <span className="badge">via {selected.status.activeRouteLabel}</span> : null}
      </div>
      {selected ? <TerminalPane host={selected} /> : <div className="panel p-6 text-[var(--muted)]">Add a friend PC to open a console.</div>}
    </div>
  );
}
