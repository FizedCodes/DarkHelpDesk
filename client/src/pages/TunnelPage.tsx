import { useEffect, useState } from "react";
import { api } from "../api";
import { HostPicker, useHostPicker } from "../components/HostPicker";

interface TunnelRecord {
  id: string;
  hostName: string;
  targetIp: string;
  targetPort: number;
  url: string;
  localPort: number;
  status: string;
}

export function TunnelPage() {
  const { hosts, selected, setHost } = useHostPicker();
  const [gateway, setGateway] = useState<string | null>(null);
  const [targetIp, setTargetIp] = useState("192.168.1.1");
  const [targetPort, setTargetPort] = useState(80);
  const [tunnels, setTunnels] = useState<TunnelRecord[]>([]);
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    const data = await api<{ tunnels: TunnelRecord[] }>("/api/tunnels");
    setTunnels(data.tunnels);
  };

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    if (!selected) return;
    void api<{ gateway: string | null }>(`/api/hosts/${selected.id}/gateway`)
      .then((data) => {
        setGateway(data.gateway);
        if (data.gateway) setTargetIp(data.gateway);
      })
      .catch(() => setGateway(null));
  }, [selected?.id]);

  const openTunnel = async (ip: string, port: number) => {
    if (!selected) return;
    setError(null);
    try {
      await api(`/api/hosts/${selected.id}/tunnels`, {
        method: "POST",
        body: JSON.stringify({ targetIp: ip, targetPort: port }),
      });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">LAN Tunnel</h1>
          <p className="text-sm text-[var(--muted)]">Temporary Lab listener forwarded over the selected SSH route.</p>
        </div>
        <HostPicker hosts={hosts} selected={selected} onChange={setHost} />
      </div>
      <div className="panel mb-4 p-4">
        <div className="text-sm text-[var(--muted)]">Detected default gateway: {gateway ?? "unknown until SSH succeeds"}</div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button className="btn btn-accent" disabled={!gateway} onClick={() => gateway && void openTunnel(gateway, 80)}>
            Open Router Admin :80
          </button>
          <button className="btn" disabled={!gateway} onClick={() => gateway && void openTunnel(gateway, 443)}>
            Open Router Admin :443
          </button>
        </div>
        <div className="mt-4 grid gap-2 md:grid-cols-[1fr_120px_auto]">
          <input className="input mono" value={targetIp} onChange={(e) => setTargetIp(e.target.value)} />
          <input className="input" type="number" value={targetPort} onChange={(e) => setTargetPort(Number(e.target.value))} />
          <button className="btn" onClick={() => void openTunnel(targetIp, targetPort)}>
            Open custom tunnel
          </button>
        </div>
        {error ? <p className="mt-3 text-sm text-[var(--danger)]">{error}</p> : null}
      </div>
      <div className="space-y-2">
        {tunnels.map((tunnel) => (
          <div key={tunnel.id} className="panel flex flex-wrap items-center justify-between gap-2 p-3">
            <div>
              <div className="font-medium">
                {tunnel.hostName} → {tunnel.targetIp}:{tunnel.targetPort}
              </div>
              <a className="text-sm text-[var(--accent)]" href={tunnel.url} target="_blank" rel="noreferrer">
                {tunnel.url}
              </a>
            </div>
            <button className="btn btn-danger" onClick={() => void api(`/api/tunnels/${tunnel.id}`, { method: "DELETE" }).then(refresh)}>
              Close Tunnel
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
