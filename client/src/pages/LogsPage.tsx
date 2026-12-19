import { useEffect, useState } from "react";
import { openEventSource } from "../api";
import { LogView } from "../components/LogView";

export function LogsPage() {
  const [filter, setFilter] = useState("");
  const [lines, setLines] = useState<string[]>([]);

  useEffect(() => {
    setLines([]);
    const query = filter.trim() ? `?q=${encodeURIComponent(filter.trim())}` : "";
    const source = openEventSource(`/api/logs/live/stream${query}`, (line) => {
      setLines((prev) => [...prev.slice(-2000), line]);
    });
    return () => source.close();
  }, [filter]);

  return (
    <div className="flex h-[calc(100vh-6rem)] flex-col">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Live Log Tail</h1>
          <p className="text-sm text-[var(--muted)]">Streaming LOG_ROOT/live-session.log with friend-name banners.</p>
        </div>
        <input
          className="input max-w-xs"
          placeholder="Filter by friend name"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>
      <LogView lines={lines} className="min-h-0 flex-1" />
    </div>
  );
}
