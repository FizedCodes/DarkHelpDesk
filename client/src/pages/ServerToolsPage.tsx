import { useEffect, useState } from "react";
import { api } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { useHosts } from "../components/HostContext";
import { useHostPicker } from "../components/HostPicker";

type Protocol = "TCP" | "UDP" | "BOTH";

interface ForwardRule {
  id: string;
  label: string;
  port: number;
  protocol: Protocol;
  enabled: boolean;
  targetHost: string;
  targetPort: number;
}

interface CoopSession {
  id: string;
  hostId: string;
  hostName: string;
  hostname: string;
  port: number;
  protocol: Protocol;
  createdAt: string;
}

interface ToolsState {
  presets: Array<{ id: string; label: string; port: number; protocol: Protocol }>;
  forwards: ForwardRule[];
  coop: CoopSession[];
  container: string;
  labZeroTierHint: string;
  zerotierCidr: string;
  peerBlockRule: string;
}

export function ServerToolsPage() {
  const { hosts } = useHosts();
  const { selected } = useHostPicker();
  const { confirm } = useConfirm();
  const [state, setState] = useState<ToolsState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [port, setPort] = useState(25565);
  const [protocol, setProtocol] = useState<Protocol>("BOTH");
  const [coopHostId, setCoopHostId] = useState(selected?.id ?? "");
  const [coopPort, setCoopPort] = useState(25565);
  const [coopProtocol, setCoopProtocol] = useState<Protocol>("BOTH");
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const data = await api<ToolsState>("/api/server-tools");
    setState(data);
  };

  useEffect(() => {
    void load().catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  useEffect(() => {
    if (selected?.id) setCoopHostId(selected.id);
  }, [selected?.id]);

  const addForward = async (preset?: { label: string; port: number; protocol: Protocol }) => {
    setBusy(true);
    setError(null);
    try {
      await api("/api/server-tools/forwards", {
        method: "POST",
        body: JSON.stringify({
          label: preset?.label ?? (label || `Port ${port}`),
          port: preset?.port ?? port,
          protocol: preset?.protocol ?? protocol,
        }),
      });
      setLabel("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleForward = async (rule: ForwardRule) => {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/server-tools/forwards/${rule.id}`, {
        method: "PUT",
        body: JSON.stringify({ ...rule, enabled: !rule.enabled }),
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await load().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const removeForward = async (rule: ForwardRule) => {
    const ok = await confirm({
      title: `Remove ${rule.label}?`,
      message: "This closes the Lab ZeroTier port forward and keeps other inbound ports blocked.",
      target: `${rule.protocol} ${rule.port}`,
      confirmLabel: "Remove forward",
    });
    if (!ok) return;
    await api(`/api/server-tools/forwards/${rule.id}`, { method: "DELETE" });
    await load();
  };

  const openCoop = async () => {
    const host = hosts.find((item) => item.id === coopHostId);
    if (!host) return;
    const ok = await confirm({
      title: "Open a co-op port on the friend PC?",
      message: `This changes Windows Firewall on ${host.name} so ZeroTier peers (${state?.zerotierCidr ?? "10.241.0.0/16"}) can reach ${coopProtocol} ${coopPort}. It coordinates with ${state?.peerBlockRule ?? "DarkTech-ZeroTier-Block-Peers"} and stays temporary until you close it.`,
      target: `${host.name} · ${host.hostname} · ${coopProtocol} ${coopPort}`,
      confirmLabel: "Open co-op port",
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/api/hosts/${host.id}/coop`, {
        method: "POST",
        body: JSON.stringify({ port: coopPort, protocol: coopProtocol, confirm: true }),
      });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const closeCoop = async (session: CoopSession) => {
    const ok = await confirm({
      title: "Close this co-op port?",
      message: "The temporary Windows Firewall allow rule is removed and the ZeroTier peer block is restored if no other co-op ports remain.",
      target: `${session.hostName} · ${session.protocol} ${session.port}`,
      confirmLabel: "Close port",
    });
    if (!ok) return;
    await api(`/api/hosts/${session.hostId}/coop/${session.id}?confirm=1`, {
      method: "DELETE",
      body: JSON.stringify({ confirm: true }),
    });
    await load();
  };

  const closeAll = async () => {
    const ok = await confirm({
      title: "Close all co-op ports?",
      message: "Every temporary co-op firewall rule is removed from friend PCs.",
      confirmLabel: "Close All Co-op Ports",
    });
    if (!ok) return;
    await api("/api/server-tools/coop/close-all", { method: "POST", body: JSON.stringify({ confirm: true }) });
    await load();
  };

  if (!state) return <div className="text-[var(--muted)]">Loading Server Tools...</div>;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold">Server Tools</h1>
        <p className="text-sm text-[var(--muted)]">
          Hub-and-spoke port management for Lab hosting and temporary ZeroTier co-op sessions.
        </p>
      </div>
      {error ? <p className="text-sm text-[var(--danger)]">{error}</p> : null}
      {state.coop.length > 0 ? (
        <div className="panel border-[#6b5a2c] bg-[#2f2817] p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              Active co-op session{state.coop.length === 1 ? "" : "s"}:{" "}
              {state.coop.map((item) => `${item.hostName} ${item.protocol} ${item.port}`).join(" · ")}
            </div>
            <button className="btn btn-danger" onClick={() => void closeAll()}>
              Close All Co-op Ports
            </button>
          </div>
        </div>
      ) : null}

      <section className="panel p-4">
        <h2 className="text-lg font-semibold">Server → Friends Port Forwarding</h2>
        <p className="mb-3 text-sm text-[var(--muted)]">
          Lab hosts games or media through the isolated <span className="mono">{state.container}</span> container (
          {state.labZeroTierHint}). Only the ports you enable are forwarded; every other inbound ZeroTier port stays blocked.
        </p>
        <div className="mb-3 flex flex-wrap gap-2">
          {state.presets.map((preset) => (
            <button key={preset.id} className="btn" disabled={busy} onClick={() => void addForward(preset)}>
              {preset.label} · {preset.protocol} {preset.port}
            </button>
          ))}
        </div>
        <div className="mb-4 grid gap-2 md:grid-cols-[1fr_120px_120px_auto]">
          <input className="input" placeholder="Custom label" value={label} onChange={(e) => setLabel(e.target.value)} />
          <input className="input" type="number" value={port} onChange={(e) => setPort(Number(e.target.value))} />
          <select className="input" value={protocol} onChange={(e) => setProtocol(e.target.value as Protocol)}>
            <option>TCP</option>
            <option>UDP</option>
            <option>BOTH</option>
          </select>
          <button className="btn btn-accent" disabled={busy} onClick={() => void addForward()}>
            Add forward
          </button>
        </div>
        <div className="space-y-2">
          {state.forwards.length === 0 ? <div className="text-sm text-[var(--muted)]">No Lab port forwards yet.</div> : null}
          {state.forwards.map((rule) => (
            <div key={rule.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--line)] px-3 py-2">
              <div>
                <div className="font-medium">{rule.label}</div>
                <div className="mono text-xs text-[var(--muted)]">
                  {rule.protocol} {rule.port} → {rule.targetHost}:{rule.targetPort}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span className={`badge ${rule.enabled ? "badge-online" : "badge-offline"}`}>{rule.enabled ? "On" : "Off"}</span>
                <button className="btn" disabled={busy} onClick={() => void toggleForward(rule)}>
                  {rule.enabled ? "Turn off" : "Turn on"}
                </button>
                <button className="btn btn-danger" onClick={() => void removeForward(rule)}>
                  Remove
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="panel p-4">
        <h2 className="text-lg font-semibold">Co-op Game Hosting</h2>
        <p className="mb-3 text-sm text-[var(--muted)]">
          Temporarily open one port on a friend PC so others can join over ZeroTier P2P. Read-only checks stay silent; firewall changes always ask first.
        </p>
        <div className="mb-4 grid gap-2 md:grid-cols-[1fr_120px_120px_auto]">
          <select className="input" value={coopHostId} onChange={(e) => setCoopHostId(e.target.value)}>
            <option value="">Pick a friend PC</option>
            {hosts.map((host) => (
              <option key={host.id} value={host.id}>
                {host.name} ({host.hostname})
              </option>
            ))}
          </select>
          <input className="input" type="number" value={coopPort} onChange={(e) => setCoopPort(Number(e.target.value))} />
          <select className="input" value={coopProtocol} onChange={(e) => setCoopProtocol(e.target.value as Protocol)}>
            <option>TCP</option>
            <option>UDP</option>
            <option>BOTH</option>
          </select>
          <button className="btn btn-accent" disabled={!coopHostId || busy} onClick={() => void openCoop()}>
            Open co-op port
          </button>
        </div>
        <div className="space-y-2">
          {state.coop.length === 0 ? <div className="text-sm text-[var(--muted)]">No co-op ports are open.</div> : null}
          {state.coop.map((session) => (
            <div key={session.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--line)] px-3 py-2">
              <div>
                <div className="font-medium">
                  {session.hostName} · {session.hostname}
                </div>
                <div className="mono text-xs text-[var(--muted)]">
                  {session.protocol} {session.port} · opened {new Date(session.createdAt).toLocaleString()}
                </div>
              </div>
              <button className="btn btn-danger" onClick={() => void closeCoop(session)}>
                Close
              </button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
