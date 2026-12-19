import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, archiveRawUrl, openEventSource } from "../api";
import { ActionDrawer } from "../components/ActionDrawer";
import { HostForm } from "../components/HostForm";
import { Lightbox } from "../components/Lightbox";
import { LogView } from "../components/LogView";
import { hostToInput, type FriendHost, type HostInput, type HostRouteOverride, type JobRecord } from "../types";

function formatSeen(value: string | null | undefined): string {
  if (!value) return "Never";
  return new Date(value).toLocaleString();
}

export function FleetPage() {
  const [hosts, setHosts] = useState<FriendHost[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<FriendHost | "new" | null>(null);
  const [actionHost, setActionHost] = useState<FriendHost | null>(null);
  const [scanHost, setScanHost] = useState<FriendHost | null>(null);
  const [scanLines, setScanLines] = useState<string[]>([]);
  const [shotHost, setShotHost] = useState<FriendHost | null>(null);
  const [shots, setShots] = useState<string[]>([]);
  const [shotStatus, setShotStatus] = useState("");
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = async () => {
    const data = await api<{ hosts: FriendHost[] }>("/api/hosts");
    setHosts(data.hosts);
  };

  useEffect(() => {
    void load().catch((err) => setError(err instanceof Error ? err.message : String(err)));
    const timer = setInterval(() => {
      void load().catch(() => undefined);
    }, 5000);
    return () => clearInterval(timer);
  }, []);

  const onlineCount = useMemo(() => hosts.filter((host) => host.status?.online).length, [hosts]);

  const saveHost = async (input: HostInput) => {
    if (editing && editing !== "new") {
      await api(`/api/hosts/${editing.id}`, { method: "PUT", body: JSON.stringify(input) });
    } else {
      await api("/api/hosts", { method: "POST", body: JSON.stringify(input) });
    }
    setEditing(null);
    await load();
  };

  const removeHost = async (host: FriendHost) => {
    if (!window.confirm(`Remove ${host.name} from the fleet?`)) return;
    await api(`/api/hosts/${host.id}`, { method: "DELETE" });
    await load();
  };

  const setHostRoute = async (host: FriendHost, routeOverride: HostRouteOverride) => {
    setHosts((prev) => prev.map((item) => (item.id === host.id ? { ...item, routeOverride } : item)));
    try {
      await api(`/api/hosts/${host.id}`, {
        method: "PUT",
        body: JSON.stringify({ ...hostToInput(host), routeOverride }),
      });
      await api(`/api/hosts/${host.id}/probe`, { method: "POST" });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await load();
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    try {
      await api("/api/hosts/probe-all", { method: "POST" });
      await load();
    } finally {
      setRefreshing(false);
    }
  };

  const startScan = async (host: FriendHost) => {
    setScanHost(host);
    setScanLines([]);
    const data = await api<{ job: JobRecord }>(`/api/hosts/${host.id}/scan`, { method: "POST" });
    const source = openEventSource(`/api/jobs/${data.job.id}/stream`, (line) => {
      setScanLines((prev) => [...prev, line]);
    }, (job) => {
      const record = job as JobRecord;
      if (record.state !== "running") source.close();
    });
  };

  const startShots = async (host: FriendHost) => {
    setShotHost(host);
    setShots([]);
    setShotStatus("Capturing displays...");
    try {
      const data = await api<{ job: JobRecord }>(`/api/hosts/${host.id}/screenshot`, { method: "POST" });
      const poll = async () => {
        const current = await api<{ job: JobRecord }>(`/api/jobs/${data.job.id}`);
        if (current.job.state === "running") {
          setTimeout(() => void poll(), 800);
          return;
        }
        if (current.job.state === "failed") {
          setShotStatus(current.job.error || "Screenshot failed");
          return;
        }
        setShots(current.job.screenshots);
        setShotStatus(`Captured ${current.job.screenshots.length} monitor(s)`);
      };
      void poll();
    } catch (err) {
      setShotStatus(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Fleet Overview</h1>
          <p className="text-sm text-[var(--muted)]">
            {hosts.length} friend PC{hosts.length === 1 ? "" : "s"} · {onlineCount} online
          </p>
        </div>
        <div className="flex gap-2">
          <button className="btn" onClick={() => void refresh()} disabled={refreshing}>
            {refreshing ? "Refreshing..." : "Refresh Status"}
          </button>
          <button className="btn btn-accent" onClick={() => setEditing("new")}>
            Add PC
          </button>
        </div>
      </div>
      {error ? <p className="mb-3 text-sm text-[var(--danger)]">{error}</p> : null}
      {hosts.length === 0 ? (
        <div className="panel p-8 text-center text-[var(--muted)]">No friend PCs yet. Add one to start probing SSH reachability.</div>
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {hosts.map((host) => (
            <article key={host.id} className="panel p-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold">{host.name}</h2>
                  <div className="mono text-sm text-[var(--muted)]">
                    {host.hostname} · {host.zerotierIp}:{host.sshPort}
                  </div>
                </div>
                <div className="flex flex-col items-end gap-1">
                  <span className={`badge ${host.status?.online ? "badge-online" : "badge-offline"}`}>
                    {host.status?.online ? "Online" : "Offline"}
                  </span>
                  {host.status?.activeRouteLabel ? (
                    <span className="badge">via {host.status.activeRouteLabel}</span>
                  ) : null}
                </div>
              </div>
              <div className="mt-3 grid gap-1 text-sm text-[var(--muted)]">
                <div>SSH user: {host.sshUsername}</div>
                <div>
                  Lab route: {host.routes?.lab.host ?? host.zerotierIp}:{host.routes?.lab.port ?? host.sshPort}
                </div>
                <div>
                  Grok Bot route:{" "}
                  {host.routes?.grokbot ? `${host.routes.grokbot.host}:${host.routes.grokbot.port}` : "not configured"}
                </div>
                <div>Last seen: {formatSeen(host.status?.lastSeen)}</div>
                <div>Last check: {formatSeen(host.status?.lastChecked)}</div>
                {host.notes ? <div>Notes: {host.notes}</div> : null}
                <label className="mt-1 block">
                  Host route override
                  <select
                    className="input mt-1"
                    value={host.routeOverride ?? "inherit"}
                    onChange={(e) => void setHostRoute(host, e.target.value as HostRouteOverride)}
                  >
                    <option value="inherit">Inherit global SSH Host</option>
                    <option value="auto">Auto (Failover)</option>
                    <option value="grokbot">Grok Bot</option>
                    <option value="lab">Lab</option>
                  </select>
                </label>
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                <Link className="btn" to={`/console?host=${host.id}`}>
                  Console
                </Link>
                <Link className="btn" to={`/desktop?host=${host.id}`}>
                  Remote Desktop
                </Link>
                <Link className="btn" to={`/files?host=${host.id}`}>
                  Files
                </Link>
                <Link className="btn" to={`/processes?host=${host.id}`}>
                  Processes
                </Link>
                <Link className="btn" to={`/network?host=${host.id}&run=1`}>
                  Network Check (~5s)
                </Link>
                <Link className="btn" to={`/tunnel?host=${host.id}`}>
                  LAN Tunnel
                </Link>
                <button className="btn" onClick={() => void startScan(host)}>
                  Silent Scan
                </button>
                <button className="btn" onClick={() => void startShots(host)}>
                  Screenshot
                </button>
                <button className="btn" onClick={() => setActionHost(host)}>
                  Visible Fix
                </button>
                <Link className="btn" to={`/archives?friend=${encodeURIComponent(`${host.name} (${host.hostname})`)}`}>
                  Logs
                </Link>
                <button className="btn" onClick={() => setEditing(host)}>
                  Edit
                </button>
                <button className="btn btn-danger" onClick={() => void removeHost(host)}>
                  Remove
                </button>
              </div>
            </article>
          ))}
        </div>
      )}

      {editing ? (
        <HostForm
          initial={editing === "new" ? undefined : editing}
          onCancel={() => setEditing(null)}
          onSave={saveHost}
        />
      ) : null}
      {actionHost ? <ActionDrawer host={actionHost} onClose={() => setActionHost(null)} /> : null}

      {scanHost ? (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4">
          <div className="panel flex h-[80vh] w-full max-w-4xl flex-col p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold">
                Silent scan · {scanHost.name} ({scanHost.hostname})
              </h2>
              <button className="btn" onClick={() => setScanHost(null)}>
                Close
              </button>
            </div>
            <LogView lines={scanLines} className="min-h-0 flex-1" />
          </div>
        </div>
      ) : null}

      {shotHost ? (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4">
          <div className="panel max-h-[85vh] w-full max-w-5xl overflow-auto p-4">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2 className="font-semibold">
                  Screenshots · {shotHost.name} ({shotHost.hostname})
                </h2>
                <p className="text-sm text-[var(--muted)]">{shotStatus}</p>
              </div>
              <button className="btn" onClick={() => setShotHost(null)}>
                Close
              </button>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              {shots.map((rel) => (
                <button key={rel} className="overflow-hidden rounded-lg border border-[var(--line)]" onClick={() => setLightbox(archiveRawUrl(rel))}>
                  <img src={archiveRawUrl(rel)} alt={rel} className="w-full" />
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {lightbox ? <Lightbox src={lightbox} onClose={() => setLightbox(null)} /> : null}
    </div>
  );
}
