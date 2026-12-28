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

function SignalBars({ percent }: { percent: number | null }) {
  const strength = percent == null ? 0 : Math.max(0, Math.min(100, percent));
  const bars = [20, 40, 60, 80, 100];
  return (
    <div className="flex items-end gap-1" aria-label={`Signal ${percent ?? "n/a"}%`}>
      {bars.map((threshold, index) => (
        <span
          key={threshold}
          className="inline-block w-1.5 rounded-sm"
          style={{
            height: `${8 + index * 4}px`,
            background: strength >= threshold - 10 ? "var(--accent)" : "#2a3342",
          }}
        />
      ))}
      <span className="ml-2 text-sm">{percent == null ? "n/a" : `${percent}%`}</span>
    </div>
  );
}

function Gauge({
  label,
  value,
  unit,
  max,
  invert,
}: {
  label: string;
  value: number | null;
  unit: string;
  max: number;
  invert?: boolean;
}) {
  const ratio = value == null ? 0 : Math.max(0, Math.min(1, value / max));
  const shown = invert ? 1 - ratio : ratio;
  const radius = 54;
  const circ = 2 * Math.PI * radius;
  const dash = circ * shown;
  const tone = value == null ? "#2a3342" : invert ? (ratio < 0.25 ? "#7fd962" : ratio < 0.55 ? "#e6c07b" : "#f07178") : ratio > 0.55 ? "#7fd962" : ratio > 0.25 ? "#e6c07b" : "#f07178";
  return (
    <div className="flex flex-col items-center">
      <svg viewBox="0 0 140 140" className="h-36 w-36">
        <circle cx="70" cy="70" r={radius} fill="none" stroke="#2a3342" strokeWidth="10" />
        <circle
          cx="70"
          cy="70"
          r={radius}
          fill="none"
          stroke={tone}
          strokeWidth="10"
          strokeLinecap="round"
          strokeDasharray={`${dash} ${circ}`}
          transform="rotate(-90 70 70)"
        />
        <text x="70" y="66" textAnchor="middle" fill="#e8edf5" fontSize="22" fontWeight="650">
          {value == null ? "—" : Number.isInteger(value) ? String(value) : value.toFixed(1)}
        </text>
        <text x="70" y="86" textAnchor="middle" fill="#93a0b5" fontSize="11">
          {unit}
        </text>
      </svg>
      <div className="text-sm font-medium">{label}</div>
    </div>
  );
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

  const wifi = result?.adapterType === "Wi-Fi";

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Network Check</h1>
          <p className="text-sm text-[var(--muted)]">Wi-Fi or Ethernet first, then IP and hop stats, then speed and ping gauges.</p>
        </div>
        <button className="btn btn-accent" onClick={() => void run()} disabled={!selected || busy}>
          {busy ? "Checking..." : "Network Check (~5s)"}
        </button>
      </div>
      <ProgressBanner
        active={busy}
        label="Network Check running"
        startedAt={startedAt}
        detail="Measuring adapter details, hop reachability, ping, and throughput"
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

          <section className="panel p-4">
            <h2 className="mb-3 text-lg font-semibold">Wi-Fi / Connection</h2>
            <div className="grid gap-3 md:grid-cols-2">
              <div>
                <div className="text-xs uppercase tracking-[0.14em] text-[var(--muted)]">{wifi ? "Wi-Fi SSID" : "Uplink"}</div>
                <div className="text-base">{wifi ? result.wifi.ssid ?? "n/a" : "Ethernet"}</div>
              </div>
              <div>
                <div className="text-xs uppercase tracking-[0.14em] text-[var(--muted)]">Connection type & adapter</div>
                <div className="text-base">
                  {result.adapterType} · {result.adapterName ?? "n/a"}
                </div>
              </div>
              <div>
                <div className="text-xs uppercase tracking-[0.14em] text-[var(--muted)]">Band</div>
                <div className="text-base">{wifi ? result.wifi.band ?? "n/a" : "Wired"}</div>
              </div>
              <div>
                <div className="text-xs uppercase tracking-[0.14em] text-[var(--muted)]">Signal strength & link speed</div>
                {wifi ? <SignalBars percent={result.wifi.signalPercent} /> : <div className="text-sm text-[var(--muted)]">Ethernet link</div>}
                <div className="mt-1 text-base">{formatLinkSpeed(result.linkRxMbps)}</div>
              </div>
            </div>
          </section>

          <section className="panel p-4">
            <h2 className="mb-3 text-lg font-semibold">IP & Router / Hop Stats</h2>
            <div className="grid gap-3 md:grid-cols-2">
              <div>
                <div className="text-xs uppercase tracking-[0.14em] text-[var(--muted)]">Local IP</div>
                <div className="mono">{result.localIp ?? "n/a"}</div>
              </div>
              <div>
                <div className="text-xs uppercase tracking-[0.14em] text-[var(--muted)]">Gateway</div>
                <div className="mono">{result.gatewayIp ?? "n/a"}</div>
              </div>
              <div className="md:col-span-2">
                <div className="text-xs uppercase tracking-[0.14em] text-[var(--muted)]">DNS servers</div>
                <div className="mono">{result.dnsServers?.length ? result.dnsServers.join(", ") : "n/a"}</div>
              </div>
              <div>
                <div className="text-xs uppercase tracking-[0.14em] text-[var(--muted)]">Gateway hop</div>
                <div>{result.hops.gatewayMs ?? "fail"} ms</div>
              </div>
              <div>
                <div className="text-xs uppercase tracking-[0.14em] text-[var(--muted)]">1.1.1.1 hop</div>
                <div>{result.hops.internetMs ?? "fail"} ms</div>
              </div>
              <div>
                <div className="text-xs uppercase tracking-[0.14em] text-[var(--muted)]">DNS lookup</div>
                <div>{result.hops.dnsMs ?? "fail"} ms</div>
              </div>
              <div>
                <div className="text-xs uppercase tracking-[0.14em] text-[var(--muted)]">ZeroTier Path</div>
                <div>
                  {result.zerotier?.path === "direct" ? "DIRECT" : result.zerotier?.path === "relay" ? "RELAY" : "Unknown"}
                  {result.zerotier?.latencyMs != null ? ` · ${result.zerotier.latencyMs} ms` : ""}
                </div>
                {result.zerotier?.detail ? <div className="mono mt-1 text-xs text-[var(--muted)]">{result.zerotier.detail}</div> : null}
              </div>
            </div>
          </section>

          <section className="panel p-4">
            <h2 className="mb-3 text-lg font-semibold">Speed & Ping</h2>
            <div className="grid gap-4 md:grid-cols-3">
              <Gauge label="Ping / Latency" value={result.latencyMs} unit="ms" max={200} invert />
              <Gauge label="Internet Download" value={result.internetMbps} unit="Mbps" max={200} />
              <Gauge label="SFTP Throughput" value={result.sshMbps} unit="Mbps" max={100} />
            </div>
            <div className="mt-3 text-center text-sm text-[var(--muted)]">Jitter: {result.jitterMs ?? "n/a"} ms</div>
          </section>
        </div>
      ) : error ? null : (
        <div className="panel p-6 text-[var(--muted)]">Run Network Check to measure Remote Desktop readiness.</div>
      )}
    </div>
  );
}
