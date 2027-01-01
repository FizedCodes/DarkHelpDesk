import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { CaptureView, SnapshotRecord } from "../types";

const PAGE_SIZE = 8;

/**
 * Periodic Snapshot Capture for one PC. This is deliberately separate from
 * Live Session / Remote Desktop: independent JPEG snapshots, not a stream.
 * The displayed image only changes when a new snapshot id arrives.
 */
export function SnapshotCapturePanel({ hostId, hostName }: { hostId: string; hostName: string }) {
  const [view, setView] = useState<CaptureView | null>(null);
  const [intervalSeconds, setIntervalSeconds] = useState(5);
  const [retentionDays, setRetentionDays] = useState(7);
  const [history, setHistory] = useState<SnapshotRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<SnapshotRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [issuedToken, setIssuedToken] = useState<string | null>(null);
  const latestIdRef = useRef<string | null>(null);
  const pageRef = useRef(1);
  pageRef.current = page;

  const loadHistory = useCallback(
    async (nextPage: number) => {
      const data = await api<{ items: SnapshotRecord[]; total: number }>(
        `/api/hosts/${hostId}/capture/snapshots?page=${nextPage}&pageSize=${PAGE_SIZE}`,
      );
      setHistory(data.items);
      setTotal(data.total);
    },
    [hostId],
  );

  const load = useCallback(async () => {
    try {
      const data = await api<CaptureView>(`/api/hosts/${hostId}/capture`);
      setView(data);
      setRetentionDays(data.retentionDays);
      const latestId = data.latest?.id ?? null;
      if (latestId !== latestIdRef.current) {
        latestIdRef.current = latestId;
        setSelected(data.latest);
        await loadHistory(pageRef.current);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [hostId, loadHistory]);

  useEffect(() => {
    latestIdRef.current = null;
    setPage(1);
    void load();
    const timer = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(timer);
  }, [load, hostId]);

  const canControl = view?.role !== "viewer";
  const running = view?.job?.desired_state === "running";
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const shown = selected ?? view?.latest;

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel mb-4 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-xs uppercase tracking-[0.16em] text-[var(--muted)]">Periodic Snapshot Capture</div>
          <div className="text-sm text-[var(--muted)]">
            Independent JPEG snapshots over HTTPS — not Live Session, not a video stream.
          </div>
        </div>
        <span className="badge" aria-label={`Snapshot capture status: ${view?.status ?? "Stale/Unknown"}`}>
          {view?.status ?? "Stale/Unknown"}
        </span>
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <label className="text-sm">
          Interval (seconds, min 5)
          <input
            className="input ml-2 w-24"
            type="number"
            min={5}
            step={1}
            value={intervalSeconds}
            onChange={(e) => setIntervalSeconds(Math.max(5, Number(e.target.value) || 5))}
          />
        </label>
        <button
          className="btn btn-accent"
          disabled={busy || !canControl || running}
          onClick={() =>
            void act(() =>
              api(`/api/hosts/${hostId}/capture/start`, {
                method: "POST",
                body: JSON.stringify({ interval_seconds: Math.max(5, intervalSeconds) }),
              }),
            )
          }
        >
          Start Snapshot Capture
        </button>
        <button
          className="btn btn-danger"
          disabled={busy || !canControl || !running}
          onClick={() => void act(() => api(`/api/hosts/${hostId}/capture/stop`, { method: "POST", body: "{}" }))}
        >
          Stop Snapshot Capture
        </button>
        <label className="text-sm">
          Retention (days)
          <input
            className="input ml-2 w-20"
            type="number"
            min={1}
            max={365}
            value={retentionDays}
            onChange={(e) => setRetentionDays(Number(e.target.value) || 7)}
          />
        </label>
        <button
          className="btn"
          disabled={busy || view?.role === "viewer"}
          onClick={() =>
            void act(() => api("/api/settings/capture-retention", { method: "PUT", body: JSON.stringify({ retentionDays }) }))
          }
        >
          Save Retention
        </button>
        <button
          className="btn"
          disabled={busy || view?.role !== "admin"}
          onClick={() =>
            void act(async () => {
              const data = await api<{ agentToken: string }>(`/api/hosts/${hostId}/capture/agent-token`, { method: "POST", body: "{}" });
              setIssuedToken(data.agentToken);
            })
          }
        >
          {view?.agentEnrolled ? "Rotate Agent Token" : "Issue Agent Token"}
        </button>
      </div>

      {!canControl ? <p className="mt-2 text-sm text-[var(--muted)]">Viewer role: snapshots are read-only.</p> : null}
      {!view?.agentEnrolled ? (
        <p className="mt-2 text-sm text-[var(--muted)]">
          No agent token yet for {hostName}. Issue one and install the Windows snapshot agent on that PC — capture is
          controlled from here, not from the PC.
        </p>
      ) : null}
      {issuedToken ? (
        <p className="mt-2 break-all rounded border border-[var(--line)] p-2 text-xs">
          Agent token (shown once): <span className="mono">{issuedToken}</span>
        </p>
      ) : null}
      {view?.lastHeartbeatAt ? (
        <p className="mt-2 text-xs text-[var(--muted)]">
          Last agent heartbeat: {new Date(view.lastHeartbeatAt).toLocaleString()}
          {view.lastAckAt ? ` · Last ack: ${view.ackedState ?? ""} at ${new Date(view.lastAckAt).toLocaleString()}` : ""}
        </p>
      ) : null}
      {error ? <p className="mt-2 text-sm text-[var(--danger)]">{error}</p> : null}

      {shown ? (
        <div className="mt-3">
          <img
            key={shown.id}
            src={`/api/hosts/${hostId}/capture/snapshots/${shown.id}/image`}
            alt={`Latest desktop snapshot for ${hostName}`}
            className="w-full max-w-3xl rounded border border-[var(--line)]"
          />
          <div className="mt-1 text-xs text-[var(--muted)]">
            {new Date(shown.captured_at).toLocaleString()} · #{shown.sequence} · {shown.width}×{shown.height}
          </div>
        </div>
      ) : (
        <p className="mt-3 text-sm text-[var(--muted)]">No snapshots yet.</p>
      )}

      {history.length > 0 ? (
        <div className="mt-3">
          <div className="mb-2 flex items-center justify-between text-sm">
            <span>
              Snapshot history · {total} · page {page}/{pages}
            </span>
            <span className="flex gap-2">
              <button
                className="btn"
                disabled={page <= 1}
                onClick={() => {
                  const next = page - 1;
                  setPage(next);
                  void loadHistory(next);
                }}
              >
                Previous
              </button>
              <button
                className="btn"
                disabled={page >= pages}
                onClick={() => {
                  const next = page + 1;
                  setPage(next);
                  void loadHistory(next);
                }}
              >
                Next
              </button>
            </span>
          </div>
          <div className="grid grid-cols-4 gap-2 md:grid-cols-8">
            {history.map((snap) => (
              <button key={snap.id} className="overflow-hidden rounded border border-[var(--line)]" onClick={() => setSelected(snap)}>
                <img
                  src={`/api/hosts/${hostId}/capture/snapshots/${snap.id}/image`}
                  alt={`Snapshot ${snap.sequence} at ${snap.captured_at}`}
                  className="w-full"
                  loading="lazy"
                />
                <span className="block p-1 text-[10px] text-[var(--muted)]">#{snap.sequence}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
