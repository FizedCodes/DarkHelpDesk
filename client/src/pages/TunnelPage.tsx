import { useEffect, useMemo, useRef, useState } from "react";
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

function previewHref(tunnelId: string, path: string): string {
  const trimmed = path.trim() || "/";
  const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return `/api/tunnels/${tunnelId}/preview${normalized === "/" ? "/" : normalized}`;
}

function pathFromPreviewLocation(tunnelId: string, pathname: string, search: string): string {
  const prefix = `/api/tunnels/${tunnelId}/preview`;
  const rest = pathname.startsWith(prefix) ? pathname.slice(prefix.length) || "/" : pathname || "/";
  return `${rest.startsWith("/") ? rest : `/${rest}`}${search}`;
}

export function previewPathFromFrameLocation(
  tunnelId: string,
  loc: { href?: string; pathname?: string; search?: string } | null | undefined,
): string | null {
  if (!loc) return null;
  const href = loc.href ?? "";
  const pathname = loc.pathname ?? "";
  if (!href || href === "about:blank" || href.startsWith("about:")) return null;
  const prefix = `/api/tunnels/${tunnelId}/preview`;
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`) && !href.includes(prefix)) return null;
  return pathFromPreviewLocation(tunnelId, pathname, loc.search ?? "");
}

export function TunnelPage() {
  const { selected } = useHostPicker();
  const { confirm } = useConfirm();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [gateway, setGateway] = useState<string | null>(null);
  const [targetIp, setTargetIp] = useState("192.168.1.1");
  const [targetPort, setTargetPort] = useState(80);
  const [tunnels, setTunnels] = useState<TunnelRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [startedAt, setStartedAt] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [previewHeight, setPreviewHeight] = useState(520);
  const [previewPath, setPreviewPath] = useState("/");
  const [frameSrc, setFrameSrc] = useState("");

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

  const preview = tunnels.find((tunnel) => tunnel.id === previewId) ?? tunnels[0];

  useEffect(() => {
    if (!preview) {
      setFrameSrc("");
      setPreviewPath("/");
      return;
    }
    setPreviewPath("/");
    setFrameSrc(previewHref(preview.id, "/"));
  }, [preview?.id]);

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

  const navigatePreview = (path: string) => {
    if (!preview) return;
    const next = path.trim() || "/";
    const normalized = next.startsWith("/") ? next : `/${next}`;
    setPreviewPath(normalized);
    setFrameSrc(previewHref(preview.id, normalized));
  };

  const previewWindow = () => iframeRef.current?.contentWindow ?? null;
  const reachableHost = window.location.hostname;
  const sameOriginPreview = preview ? `${window.location.origin}${previewHref(preview.id, previewPath)}` : "";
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
                    Same-origin preview: <span className="mono text-[var(--accent)]">{previewHref(tunnel.id, "/")}</span>
                  </>
                ) : (
                  <>
                    Dashboard proxy: <span className="mono text-[var(--accent)]">{tunnel.proxyPath}</span>
                  </>
                )}
              </div>
              <div className="text-xs text-[var(--muted)]">
                {tunnel.httpPreview
                  ? `HTTPS preview on this dashboard · HTTP listener still available at ${tunnelRootUrl(tunnel)}`
                  : `Raw TCP on this dashboard host: ${reachableHost}:${tunnel.localPort}${tunnel.localHost === "127.0.0.1" ? " · bound to localhost unless BIND_HOST is a Tailscale IP" : ""}`}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <button className="btn" onClick={() => setPreviewId(tunnel.id)}>
                Preview
              </button>
              <a
                className="btn"
                href={tunnel.httpPreview ? previewHref(tunnel.id, "/") : tunnel.proxyPath}
                target="_blank"
                rel="noreferrer"
              >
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
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <button className="btn text-xs" type="button" onClick={() => previewWindow()?.history.back()}>
              Back
            </button>
            <button className="btn text-xs" type="button" onClick={() => previewWindow()?.history.forward()}>
              Forward
            </button>
            <button
              className="btn text-xs"
              type="button"
              onClick={() => {
                const win = previewWindow();
                if (win) win.location.reload();
                else navigatePreview(previewPath);
              }}
            >
              Reload
            </button>
            <form
              className="flex min-w-[12rem] flex-1 items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                navigatePreview(previewPath);
              }}
            >
              <input
                className="input mono"
                value={previewPath}
                onChange={(event) => setPreviewPath(event.target.value)}
                aria-label="Preview path"
                placeholder="/"
              />
            </form>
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
            <a className="btn" href={sameOriginPreview} target="_blank" rel="noreferrer">
              Open in new tab
            </a>
            {preview.httpPreview ? (
              <a className="btn" href={tunnelRootUrl(preview)} target="_blank" rel="noreferrer">
                Open tunnel port
              </a>
            ) : null}
          </div>
          {preview.httpPreview || preview.targetPort === 80 || preview.targetPort === 443 ? (
            <iframe
              ref={iframeRef}
              title="LAN tunnel preview"
              src={frameSrc || previewHref(preview.id, "/")}
              className="w-full rounded-lg border border-[var(--line)] bg-white"
              style={{ height: previewHeight }}
              onLoad={() => {
                try {
                  const loc = iframeRef.current?.contentWindow?.location;
                  if (!loc || !preview) return;
                  const next = previewPathFromFrameLocation(preview.id, loc);
                  if (next) setPreviewPath(next);
                } catch {
                  // Ignore cross-origin reads if a page navigates away from the preview proxy.
                }
              }}
            />
          ) : (
            <div className="rounded-lg border border-[var(--line)] p-4 text-sm text-[var(--muted)]">
              This port is treated as raw TCP. From a device that can reach DarkHelpDesk, connect to{" "}
              <span className="mono text-[var(--text)]">{tcpAddress}</span>. If the dashboard is bound to localhost, bind it to the Lab
              Tailscale IP first. You can still try the HTTP preview if the service speaks HTTP.
              <div className="mt-3">
                <iframe
                  ref={iframeRef}
                  title="LAN tunnel preview"
                  src={frameSrc || previewHref(preview.id, "/")}
                  className="w-full rounded-lg border border-[var(--line)] bg-white"
                  style={{ height: previewHeight }}
                />
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
