import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import { useHostPicker } from "../components/HostPicker";
import { ProgressBanner } from "../components/ProgressBanner";

function formatLinkSpeed(mbps: number | null): string {
  if (mbps === null) return "n/a";
  if (mbps >= 1000) return `${Number((mbps / 1000).toFixed(2))} Gbps`;
  if (mbps < 1) return `${Number((mbps * 1000).toFixed(0))} Kbps`;
  return `${mbps} Mbps`;
}

interface NetworkResult {
  latencyMs: number | null;
  jitterMs: number | null;
  sshMbps: number | null;
  internetMbps: number | null;
  readiness: string;
  verdict: string;
  adapterType: string;
  adapterName: string | null;
  localIp: string | null;
  dnsServers: string[];
  linkRxMbps: number | null;
  wifi: { ssid: string | null; signalPercent: number | null; band: string | null };
  zerotier: { path: "direct" | "relay" | "unknown"; latencyMs: number | null; peer: string | null; detail: string | null };
  gatewayIp: string | null;
  hops: { gatewayMs: number | null; internetMs: number | null; dnsMs: number | null };
}

export function NetworkPage() {
  const { selected } = useHostPicker();
  const [params] = useSearchParams();
  const [result, setResult] = useState<NetworkResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [startedAt, setStartedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const autoRan = useRef(false);

  const run = async () => {
    if (!selected) return;
    setBusy(true);
    setStartedAt(new Date().toISOString());
    setError(null);
    try {
      const data = await api<{ result: NetworkResult }>(`/api/hosts/${selected.id}/network-check`, { method: "POST" });
      setResult(data.result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    setResult(null);
    autoRan.current = false;
  }, [selected?.id]);

  useEffect(() => {
    if (autoRan.current || params.get("run") !== "1" || !selected) return;
    autoRan.current = true;
    void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params, selected?.id]);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Network Check</h1>
          <p className="text-sm text-[var(--muted)]">SSH latency, throughput, ZeroTier path, adapter, Wi-Fi, and 3-hop reachability.</p>
        </div>
        <button className="btn btn-accent" onClick={() => void run()} disabled={!selected || busy}>
          {busy ? "Checking..." : "Network Check (~5s)"}
        </button>
      </div>
      <ProgressBanner
        active={busy}
        label="Network Check running"
        startedAt={startedAt}
        detail="Measuring SSH latency, SFTP throughput, adapter details, and hop reachability"
      />
      {error ? <p className="mb-3 text-sm text-[var(--danger)]">{error}</p> : null}
      {result ? (
        <div className="space-y-4">
          <div className="panel p-4">
            <div className="text-lg font-semibold">{result.verdict}</div>
            <div className="mt-2">
              <span className="badge">Remote Desktop Ready: {result.readiness}</span>
            </div>
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            <div className="panel p-4 text-sm">SSH latency: {result.latencyMs ?? "n/a"} ms</div>
            <div className="panel p-4 text-sm">Jitter: {result.jitterMs ?? "n/a"} ms</div>
            <div className="panel p-4 text-sm">SFTP throughput: {result.sshMbps ?? "n/a"} Mbps</div>
            <div className="panel p-4 text-sm">Internet download: {result.internetMbps ?? "n/a"} Mbps</div>
            <div className="panel p-4 text-sm">Connection: {result.adapterType === "Ethernet" ? "Ethernet" : result.adapterType}</div>
            <div className="panel p-4 text-sm">Adapter: {result.adapterName ?? "n/a"}</div>
            <div className="panel p-4 text-sm">Link speed: {formatLinkSpeed(result.linkRxMbps)}</div>
            <div className="panel p-4 text-sm">Local IP: {result.localIp ?? "n/a"}</div>
            <div className="panel p-4 text-sm">DNS: {result.dnsServers?.length ? result.dnsServers.join(", ") : "n/a"}</div>
            <div className="panel p-4 text-sm">
              ZeroTier path: {result.zerotier?.path === "direct" ? "Direct P2P" : result.zerotier?.path === "relay" ? "Relay" : "Unknown"}
              {result.zerotier?.latencyMs != null ? ` · ${result.zerotier.latencyMs} ms` : ""}
            </div>
            {result.adapterType === "Wi-Fi" ? (
              <>
                <div className="panel p-4 text-sm">Wi-Fi SSID: {result.wifi.ssid ?? "n/a"}</div>
                <div className="panel p-4 text-sm">Signal: {result.wifi.signalPercent ?? "n/a"}%</div>
                <div className="panel p-4 text-sm">Band: {result.wifi.band ?? "n/a"}</div>
              </>
            ) : (
              <div className="panel p-4 text-sm">Uplink: {result.adapterType === "Ethernet" ? "Ethernet" : "Not Wi-Fi"}</div>
            )}
            <div className="panel p-4 text-sm">Gateway: {result.gatewayIp ?? "n/a"}</div>
            <div className="panel p-4 text-sm">Hop gateway: {result.hops.gatewayMs ?? "fail"} ms</div>
            <div className="panel p-4 text-sm">Hop 1.1.1.1: {result.hops.internetMs ?? "fail"} ms</div>
            <div className="panel p-4 text-sm">DNS lookup: {result.hops.dnsMs ?? "fail"} ms</div>
          </div>
        </div>
      ) : error ? null : (
        <div className="panel p-6 text-[var(--muted)]">Run Network Check to measure Remote Desktop readiness.</div>
      )}
    </div>
  );
}
