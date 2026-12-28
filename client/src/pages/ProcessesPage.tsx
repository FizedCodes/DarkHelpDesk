import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { useHostPicker } from "../components/HostPicker";
import { ProgressBanner } from "../components/ProgressBanner";
import { useRelay } from "../components/RelayContext";
import { withHostParam } from "../hostQuery";
import { isProtectedProcess } from "../processGuard";
import {
  defaultDirection,
  filterProcesses,
  formatPercent,
  formatRam,
  formatRate,
  sortProcesses,
  type ProcessScope,
  type ProcessSortKey,
  type SortDirection,
} from "../processView";
import type { ProcessImpact, ProcessInfo, ProcessSnapshot, SystemLoad } from "../types";

const AUTO_REFRESH_OPTIONS = [
  { value: 0, label: "Auto-refresh: Off" },
  { value: 5000, label: "Every 5s" },
  { value: 10000, label: "Every 10s" },
];

const impactClass: Record<ProcessImpact, string> = {
  high: "border-[#6d3038] bg-[#3a1c22] text-[#ffc9cd]",
  medium: "border-[#6b5a2c] bg-[#2f2817] text-[#f3dea6]",
  low: "border-[#2f5a28] bg-[#1a2d18] text-[#c8f5b4]",
};

export function ProcessesPage() {
  const { selected } = useHostPicker();
  const { confirm } = useConfirm();
  const { relayEnabled } = useRelay();
  const navigate = useNavigate();
  const [snapshot, setSnapshot] = useState<ProcessSnapshot | null>(null);
  const [load, setLoad] = useState<SystemLoad | null>(null);
  const [loading, setLoading] = useState(false);
  const [startedAt, setStartedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<ProcessScope>("user");
  const [sortKey, setSortKey] = useState<ProcessSortKey>("cpu");
  const [sortDir, setSortDir] = useState<SortDirection>("desc");
  const [autoMs, setAutoMs] = useState(0);
  const [killTarget, setKillTarget] = useState<ProcessInfo | null>(null);
  const inFlight = useRef(false);
  const loadInFlight = useRef(false);
  const requestSeq = useRef(0);
  const hostId = selected?.id;

  const refreshLoad = useCallback(async () => {
    if (!hostId || loadInFlight.current) return;
    loadInFlight.current = true;
    try {
      const data = await api<{ load: SystemLoad }>(`/api/hosts/${hostId}/load`);
      setLoad(data.load);
    } catch {
      // Keep the last load sample if a poll fails.
    } finally {
      loadInFlight.current = false;
    }
  }, [hostId]);

  const refresh = useCallback(
    async (fromTimer = false) => {
      if (!hostId || (fromTimer && inFlight.current)) return;
      const seq = ++requestSeq.current;
      inFlight.current = true;
      setLoading(true);
      setStartedAt(new Date().toISOString());
      try {
        const data = await api<ProcessSnapshot>(`/api/hosts/${hostId}/processes`);
        if (seq === requestSeq.current) {
          setSnapshot(data);
          setError(null);
        }
        void refreshLoad();
      } catch (err) {
        if (seq === requestSeq.current) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === requestSeq.current) {
          inFlight.current = false;
          setLoading(false);
        }
      }
    },
    [hostId, refreshLoad],
  );

  useEffect(() => {
    setSnapshot(null);
    setLoad(null);
    setNotice(null);
    setError(null);
    setAutoMs(0);
    void refresh();
    void refreshLoad();
  }, [refresh, refreshLoad]);

  useEffect(() => {
    if (!hostId) return;
    const interval = relayEnabled ? 10_000 : 5_000;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshLoad();
    }, interval);
    return () => window.clearInterval(timer);
  }, [hostId, relayEnabled, refreshLoad]);

  useEffect(() => {
    if (!autoMs) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh(true);
    }, autoMs);
    return () => window.clearInterval(timer);
  }, [autoMs, refresh]);

  const rows = useMemo(() => {
    if (!snapshot) return [];
    return sortProcesses(filterProcesses(snapshot.processes, query, scope), sortKey, sortDir);
  }, [snapshot, query, scope, sortKey, sortDir]);

  const changeSort = (key: ProcessSortKey) => {
    if (key === sortKey) {
      setSortDir(sortDir === "asc" ? "desc" : "asc");
    } else {
      setSortKey(key);
      setSortDir(defaultDirection(key));
    }
  };

  const showInFiles = (proc: ProcessInfo) => {
    if (!hostId || !proc.folder) return;
    navigate(withHostParam("/files", hostId, { path: proc.folder }));
  };

  const copyPath = async (proc: ProcessInfo) => {
    try {
      await navigator.clipboard.writeText(proc.pathLabel);
      setNotice(`Copied ${proc.pathLabel}`);
    } catch {
      setNotice(proc.pathLabel);
    }
  };

  const header = (key: ProcessSortKey, label: string, align = "text-left") => (
    <th className={`px-2 py-2 ${align}`}>
      <button className="inline-flex items-center gap-1 hover:text-white" onClick={() => changeSort(key)}>
        {label}
        <span className="text-[10px]">{sortKey === key ? (sortDir === "asc" ? "▲" : "▼") : ""}</span>
      </button>
    </th>
  );

  return (
    <div className="flex min-w-0 flex-col md:min-h-[calc(100vh-8rem)]">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Processes</h1>
          <p className="text-sm text-[var(--muted)]">Silent, read-only snapshot over SSH. Nothing appears on the remote screen.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select className="input" style={{ width: "auto" }} value={autoMs} onChange={(e) => setAutoMs(Number(e.target.value))} aria-label="Auto-refresh interval">
            {AUTO_REFRESH_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <button className="btn btn-accent" onClick={() => void refresh()} disabled={!selected || loading}>
            {loading ? "Refreshing..." : "Refresh"}
          </button>
        </div>
      </div>

      <div className="load-bar panel mb-3 grid gap-2 p-3 text-sm md:grid-cols-3">
        <div>
          CPU <span className="mono font-semibold">{load?.cpuPercent ?? "—"}%</span>
        </div>
        <div>
          RAM{" "}
          <span className="mono font-semibold">
            {load?.ramUsedGb ?? "—"} / {load?.ramTotalGb ?? "—"} GB
            {load?.ramPercent != null ? ` (${load.ramPercent}%)` : ""}
          </span>
        </div>
        <div>
          GPU <span className="mono font-semibold">{load?.gpuPercent ?? "—"}%</span>
          {load?.deviceKind === "Laptop" ? (
            <span className="ml-3">
              Battery{" "}
              <span className="mono font-semibold">
                {load.batteryPercent ?? "—"}%{load.batteryCharging ? " charging" : load.batteryPluggedIn ? " plugged in" : ""}
              </span>
            </span>
          ) : null}
          {load?.gpuTempC != null ? <span className="ml-2 text-[var(--muted)]">{load.gpuTempC}°C</span> : null}
          {load?.vramUsedMb != null && load?.vramTotalMb != null ? (
            <span className="ml-2 text-[var(--muted)]">
              {Math.round(load.vramUsedMb)} / {Math.round(load.vramTotalMb)} MB VRAM
            </span>
          ) : null}
        </div>
      </div>

      <ProgressBanner active={loading} label="Refreshing process snapshot" startedAt={startedAt} detail="Sampling CPU, RAM, GPU, and disk over SSH" />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <input
          className="input max-w-sm"
          placeholder="Search name, PID, or file path"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search processes"
        />
        <div className="inline-flex overflow-hidden rounded-lg border border-[var(--line)]">
          {(["user", "all"] as const).map((value) => (
            <button
              key={value}
              className={`px-3 py-1.5 text-sm ${scope === value ? "bg-[#1b2733] text-white" : "text-[var(--muted)] hover:text-white"}`}
              onClick={() => setScope(value)}
            >
              {value === "user" ? "User Apps Only" : "All Processes"}
            </button>
          ))}
        </div>
        {snapshot ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
            <span className="badge">via {snapshot.routeLabel}</span>
            <span className="badge">
              {rows.length} / {snapshot.processes.length} shown
            </span>
            <span className="badge">{snapshot.cores} logical cores</span>
            {!snapshot.gpuAvailable ? <span className="badge">GPU counters unavailable</span> : null}
            <span>Updated {new Date(snapshot.sampledAt).toLocaleTimeString()}</span>
          </div>
        ) : null}
      </div>

      {error ? <p className="mb-3 text-sm text-[var(--danger)]">{error}</p> : null}
      {notice ? <p className="mb-3 text-sm text-[var(--ok)]">{notice}</p> : null}

      <div className="grid gap-2 md:hidden">
        {rows.map((proc) => {
          const locked = proc.isProtected || isProtectedProcess(proc.name, proc.pid);
          return (
            <article key={proc.pid} className="panel p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate font-medium" title={proc.name}>
                    {proc.name}
                    {locked ? <span className="badge ml-2 text-[10px]">Protected</span> : null}
                  </div>
                  <div className="mono mt-1 text-xs text-[var(--muted)]">
                    PID {proc.pid} · CPU {formatPercent(proc.cpuPercent, "—")} · RAM {formatRam(proc.ramMb)}
                  </div>
                </div>
                <button
                  className="btn btn-danger shrink-0 text-xs disabled:cursor-not-allowed disabled:opacity-40"
                  disabled={locked}
                  title={locked ? "Protected: killing this would crash Windows or cut off SSH/ZeroTier" : "Kill process"}
                  onClick={() => setKillTarget(proc)}
                >
                  Kill
                </button>
              </div>
            </article>
          );
        })}
        {rows.length === 0 ? (
          <div className="panel p-4 text-center text-sm text-[var(--muted)]">
            {loading ? "Querying processes…" : snapshot ? "No processes match." : "Press Refresh to load processes."}
          </div>
        ) : null}
      </div>

      <div className="panel hidden min-h-0 min-w-0 flex-1 overflow-auto md:block">
        <table className="w-full table-fixed text-sm">
          <colgroup>
            <col className="w-[18%]" />
            <col className="w-[7%]" />
            <col className="w-[7%]" />
            <col className="w-[8%]" />
            <col className="w-[7%]" />
            <col className="w-[14%]" />
            <col className="w-[24%]" />
            <col className="w-[15%]" />
          </colgroup>
          <thead className="sticky top-0 z-10 border-b border-[var(--line)] bg-[#141820] text-xs uppercase tracking-[0.08em] text-[var(--muted)]">
            <tr>
              {header("name", "Program / Process")}
              {header("pid", "PID", "text-right")}
              {header("cpu", "CPU", "text-right")}
              {header("ram", "RAM", "text-right")}
              {header("gpu", "GPU", "text-right")}
              {header("io", "Disk / Impact")}
              <th className="px-2 py-2 text-left">Executable path</th>
              <th className="px-2 py-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((proc) => {
              const locked = proc.isProtected || isProtectedProcess(proc.name, proc.pid);
              return (
                <tr key={proc.pid} className="border-b border-[var(--line)]/50 hover:bg-[#1b212c]">
                  <td className="truncate px-2 py-1.5" title={proc.name}>
                    {proc.name}
                    {locked ? <span className="badge ml-2 text-[10px]">Protected</span> : null}
                  </td>
                  <td className="mono px-2 py-1.5 text-right">{proc.pid}</td>
                  <td className="mono px-2 py-1.5 text-right">{formatPercent(proc.cpuPercent, "—")}</td>
                  <td className="mono px-2 py-1.5 text-right">{formatRam(proc.ramMb)}</td>
                  <td className="mono px-2 py-1.5 text-right">{snapshot?.gpuAvailable ? formatPercent(proc.gpuPercent) : "N/A"}</td>
                  <td className="truncate px-2 py-1.5">
                    <span className={`badge ${impactClass[proc.impact]}`}>{proc.impact}</span>
                    <span className="mono ml-2 text-xs text-[var(--muted)]">{formatRate(proc.ioBytesPerSec)}</span>
                  </td>
                  <td className="px-2 py-1.5">
                    <button
                      className={`mono block w-full truncate text-left text-xs ${proc.path ? "" : "text-[var(--muted)]"}`}
                      title={proc.pathLabel}
                      onClick={() => void copyPath(proc)}
                    >
                      {proc.pathLabel}
                    </button>
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right">
                    <button className="btn mr-1 text-xs" disabled={!proc.folder} onClick={() => showInFiles(proc)} title={proc.folder ?? "Path restricted"}>
                      Show in Files
                    </button>
                    <button
                      className="btn btn-danger text-xs disabled:cursor-not-allowed disabled:opacity-40"
                      disabled={locked}
                      title={locked ? "Protected: killing this would crash Windows or cut off SSH/ZeroTier" : "Kill process"}
                      onClick={() => setKillTarget(proc)}
                    >
                      Kill
                    </button>
                  </td>
                </tr>
              );
            })}
            {rows.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-3 py-6 text-center text-[var(--muted)]">
                  {loading ? "Querying processes…" : snapshot ? "No processes match." : "Press Refresh to load processes."}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {killTarget && hostId ? (
        <KillDialog
          hostId={hostId}
          hostLabel={selected ? `${selected.name} (${selected.hostname})` : hostId}
          target={killTarget}
          confirm={confirm}
          onClose={() => setKillTarget(null)}
          onKilled={(message) => {
            setKillTarget(null);
            setNotice(message);
            void refresh();
            void refreshLoad();
          }}
        />
      ) : null}
    </div>
  );
}

function KillDialog({
  hostId,
  hostLabel,
  target,
  confirm,
  onClose,
  onKilled,
}: {
  hostId: string;
  hostLabel: string;
  target: ProcessInfo;
  confirm: (options: { title: string; message: string; target?: string; confirmLabel?: string }) => Promise<boolean>;
  onClose: () => void;
  onKilled: (message: string) => void;
}) {
  const [tree, setTree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runKill = async () => {
    if (isProtectedProcess(target.name, target.pid)) {
      setError("This process is protected and cannot be killed.");
      return;
    }
    const ok = await confirm({
      title: `Kill ${target.name}?`,
      message: tree
        ? "The process and its child tree will be force-stopped silently. Unsaved work will be lost."
        : "The process is force-stopped silently. Unsaved work in it will be lost.",
      target: `${hostLabel} · ${target.name} · PID ${target.pid} · ${target.pathLabel}`,
      confirmLabel: "End Task",
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ killed: number }>(`/api/hosts/${hostId}/processes/kill`, {
        method: "POST",
        body: JSON.stringify({ pid: target.pid, name: target.name, tree }),
      });
      onKilled(`Killed ${target.name} (PID ${target.pid})${tree ? ` with its process tree (${result.killed} total)` : ""}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true">
      <div className="panel w-full max-w-lg p-5">
        <h2 className="text-lg font-semibold">Kill {target.name}?</h2>
        <p className="mt-1 text-sm text-[var(--muted)]">
          PID <span className="mono">{target.pid}</span> · {formatRam(target.ramMb)}
        </p>
        <p className="mono mt-2 break-all text-xs text-[var(--muted)]">{target.pathLabel}</p>
        <p className="mt-3 text-sm">The process is force-stopped silently. Unsaved work in it will be lost.</p>
        <label className="mt-3 flex items-center gap-2 text-sm">
          <input type="checkbox" checked={tree} onChange={(e) => setTree(e.target.checked)} />
          Kill entire process tree (<span className="mono">/T</span>)
        </label>
        {error ? <p className="mt-3 text-sm text-[var(--danger)]">{error}</p> : null}
        <div className="mt-5 flex justify-end gap-2">
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-danger" onClick={() => void runKill()} disabled={busy}>
            {busy ? "Killing..." : "Kill"}
          </button>
        </div>
      </div>
    </div>
  );
}
