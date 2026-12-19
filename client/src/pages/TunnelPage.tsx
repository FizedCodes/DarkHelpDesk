import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { useHostPicker } from "../components/HostPicker";
import { ProgressBanner } from "../components/ProgressBanner";

interface TunnelRecord {
  id: string;
  hostName: string;
  targetIp: string;
  targetPort: number;
  url: string;
  proxyPath: string;
  previewUrl?: string;
  httpPreview: boolean;
  localHost: string;
  localPort: number;
  status: string;
}

function tunnelRootUrl(tunnel: TunnelRecord): string {
  return `http://${window.location.hostname}:${tunnel.localPort}/`;
}

export function TunnelPage() {
  const { selected } = useHostPicker();
  const { confirm } = useConfirm();
  const [gateway, setGateway] = useState<string | null>(null);
  const [targetIp, setTargetIp] = useState("192.168.1.1");
  const [targetPort, setTargetPort] = useState(80);
  const [tunnels, setTunnels] = useState<TunnelRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [startedAt, setStartedAt] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [previewHeight, setPreviewHeight] = useState(520);

  const refresh = async () => {
    const data = await api<{ tunnels: TunnelRecord[] }>("/api/tunnels");
    setTunnels(data.tunnels);
    if (!previewId && data.tunnels[0]) setPreviewId(data.tunnels[0].id);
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
    setOpening(true);
    setStartedAt(new Date().toISOString());
    try {
      const data = await api<{ tunnel: TunnelRecord }>(`/api/hosts/${selected.id}/tunnels`, {
        method: "POST",
        body: JSON.stringify({ targetIp: ip, targetPort: port }),
      });
      setPreviewId(data.tunnel.id);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpening(false);
    }
  };

  const closeTunnel = async (tunnel: TunnelRecord) => {
    const ok = await confirm({
      title: "Close this LAN tunnel?",
      message: "The temporary Lab listener and SSH forward will be torn down.",
      target: `${tunnel.hostName} → ${tunnel.targetIp}:${tunnel.targetPort}`,
      confirmLabel: "Close Tunnel",
    });
    if (!ok) return;
    await api(`/api/tunnels/${tunnel.id}`, { method: "DELETE" });
    if (previewId === tunnel.id) setPreviewId(null);
    await refresh();
  };

  const preview = tunnels.find((tunnel) => tunnel.id === previewId) ?? tunnels[0];
  const reachableHost = window.location.hostname;
  const proxyUrl = preview ? (preview.httpPreview ? tunnelRootUrl(preview) : `${window.location.origin}${preview.proxyPath}`) : "";
  const tcpAddress = preview ? `${reachableHost}:${preview.localPort}` : "";

  const previewable = useMemo(() => Boolean(preview), [preview]);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">LAN Tunnel</h1>
          <p className="text-sm text-[var(--muted)]">
            HTTP and HTTPS router pages open through DarkHelpDesk on this dashboard host, so Tailscale and LTE devices can use them.
          </p>
        </div>
      </div>
      <div className="panel mb-4 p-4">
        <div className="text-sm text-[var(--muted)]">Detected default gateway: {gateway ?? "unknown until SSH succeeds"}</div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button className="btn btn-accent" disabled={!gateway || opening} onClick={() => gateway && void openTunnel(gateway, 80)}>
            Open Router Admin :80
          </button>
          <button className="btn" disabled={!gateway || opening} onClick={() => gateway && void openTunnel(gateway, 443)}>
            Open Router Admin :443
          </button>
        </div>
        <div className="mt-4 grid gap-2 md:grid-cols-[1fr_120px_auto]">
          <input className="input mono" value={targetIp} onChange={(e) => setTargetIp(e.target.value)} />
          <input className="input" type="number" value={targetPort} onChange={(e) => setTargetPort(Number(e.target.value))} />
          <button className="btn" disabled={opening} onClick={() => void openTunnel(targetIp, targetPort)}>
            Open custom tunnel
          </button>
        </div>
        {error ? <p className="mt-3 text-sm text-[var(--danger)]">{error}</p> : null}
      </div>
      <ProgressBanner active={opening} label="Opening LAN tunnel over the selected SSH route" startedAt={startedAt} />
      <div className="space-y-2">
        {tunnels.map((tunnel) => (
          <div key={tunnel.id} className="panel flex flex-wrap items-center justify-between gap-2 p-3">
            <div>
              <div className="font-medium">
                {tunnel.hostName} → {tunnel.targetIp}:{tunnel.targetPort}
              </div>
              <div className="text-sm text-[var(--muted)]">
                {tunnel.httpPreview ? (
                  <>
                    Root preview: <span className="mono text-[var(--accent)]">{tunnelRootUrl(tunnel)}</span>
                  </>
                ) : (
                  <>
                    Dashboard proxy: <span className="mono text-[var(--accent)]">{tunnel.proxyPath}</span>
                  </>
                )}
              </div>
              <div className="text-xs text-[var(--muted)]">
                {tunnel.httpPreview
                  ? `HTTP reverse proxy on ${reachableHost}:${tunnel.localPort} · bound on 0.0.0.0 while the tunnel is open`
                  : `Raw TCP on this dashboard host: ${reachableHost}:${tunnel.localPort}${tunnel.localHost === "127.0.0.1" ? " · bound to localhost unless BIND_HOST is a Tailscale IP" : ""}`}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button className="btn" onClick={() => setPreviewId(tunnel.id)}>
                Preview
              </button>
              <a className="btn" href={tunnel.httpPreview ? tunnelRootUrl(tunnel) : tunnel.proxyPath} target="_blank" rel="noreferrer">
                Open in new tab
              </a>
              <button className="btn btn-danger" onClick={() => void closeTunnel(tunnel)}>
                Close Tunnel
              </button>
            </div>
          </div>
        ))}
      </div>
      {preview && previewable ? (
        <div className="panel mt-4 p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm">
              Embedded preview · {preview.targetIp}:{preview.targetPort}
            </div>
            <div className="flex items-center gap-2">
              <label className="text-xs text-[var(--muted)]">
                Height
                <input
                  className="ml-2"
                  type="range"
                  min={280}
                  max={900}
                  value={previewHeight}
                  onChange={(e) => setPreviewHeight(Number(e.target.value))}
                />
              </label>
              <a className="btn" href={proxyUrl} target="_blank" rel="noreferrer">
                Open in new tab
              </a>
            </div>
          </div>
          {preview.httpPreview || preview.targetPort === 80 || preview.targetPort === 443 ? (
            <iframe title="LAN tunnel preview" src={tunnelRootUrl(preview)} className="w-full rounded-lg border border-[var(--line)] bg-white" style={{ height: previewHeight }} />
          ) : (
            <div className="rounded-lg border border-[var(--line)] p-4 text-sm text-[var(--muted)]">
              This port is treated as raw TCP. From a device that can reach DarkHelpDesk, connect to{" "}
              <span className="mono text-[var(--text)]">{tcpAddress}</span>. If the dashboard is bound to localhost, bind it to the Lab
              Tailscale IP first. You can still try the HTTP proxy if the service speaks HTTP.
              <div className="mt-3">
                <iframe title="LAN tunnel preview" src={preview.proxyPath} className="w-full rounded-lg border border-[var(--line)] bg-white" style={{ height: previewHeight }} />
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
