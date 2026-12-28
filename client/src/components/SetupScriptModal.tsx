import { useEffect, useState } from "react";
import { api } from "../api";
import type { SetupScriptPayload } from "../lanHost";

export function SetupScriptModal({ onClose }: { onClose: () => void }) {
  const [labLanIp, setLabLanIp] = useState("");
  const [networkId, setNetworkId] = useState("");
  const [seeded, setSeeded] = useState(false);
  const [payload, setPayload] = useState<SetupScriptPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancel = false;
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams();
      if (seeded && labLanIp.trim()) params.set("labLanIp", labLanIp.trim());
      if (seeded && networkId.trim()) params.set("zerotierNetworkId", networkId.trim());
      void api<SetupScriptPayload>(`/api/setup-script?${params.toString()}`)
        .then((data) => {
          if (cancel) return;
          setPayload(data);
          setError(null);
          if (!seeded) {
            setLabLanIp(data.labLanIp);
            setNetworkId(data.zerotierNetworkId);
            setSeeded(true);
          }
        })
        .catch((err: unknown) => {
          if (!cancel) setError(err instanceof Error ? err.message : String(err));
        });
    }, seeded ? 250 : 0);
    return () => {
      cancel = true;
      window.clearTimeout(timer);
    };
  }, [labLanIp, networkId, seeded]);

  const download = () => {
    if (!payload?.script) return;
    const blob = new Blob([payload.script], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = payload.filename || "DarkTech-Support-Setup.bat";
    link.click();
    URL.revokeObjectURL(url);
  };

  const copy = async () => {
    if (!payload?.script) return;
    await navigator.clipboard.writeText(payload.script);
    setCopied(true);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-label="Setup Script">
      <div className="panel max-h-[90vh] w-full max-w-3xl overflow-auto p-5">
        <div className="mb-3 flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Setup Script (.bat)</h2>
            <p className="text-sm text-[var(--muted)]">Three install modes. Revoke stays on the dashboard.</p>
          </div>
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>
        <ol className="mb-4 grid gap-2 text-sm">
          <li className="rounded-lg border border-[var(--line)] px-3 py-2">[1] Local Network (LAN) — 30-Day Auto-Expiry (Software KVM)</li>
          <li className="rounded-lg border border-[var(--line)] px-3 py-2">[2] ZeroTier (Remote Support — Isolated)</li>
          <li className="rounded-lg border border-[var(--line)] px-3 py-2">[3] Tailscale (Personal / Trusted)</li>
        </ol>
        <div className="grid gap-3 md:grid-cols-2">
          <label className="text-sm">
            Lab LAN IP
            <input className="input mt-1 mono" value={labLanIp} onChange={(event) => setLabLanIp(event.target.value)} />
          </label>
          <label className="text-sm">
            ZeroTier Network ID
            <input className="input mt-1 mono" value={networkId} onChange={(event) => setNetworkId(event.target.value)} />
          </label>
        </div>
        {payload ? (
          <p className="mt-3 text-xs text-[var(--muted)]">
            ZeroTier IP {payload.labZeroTierIp}
            {payload.placeholder ? " · SSH public key file was not found, so the script contains a placeholder key." : ""}
          </p>
        ) : null}
        {error ? <p className="mt-3 text-sm text-[var(--danger)]">{error}</p> : null}
        <pre className="log-view mt-3 max-h-64 p-3">{payload?.script || "Enter the Lab LAN IP to preview the script."}</pre>
        <div className="mt-4 flex justify-end gap-2">
          <button className="btn" onClick={() => void copy()} disabled={!payload?.script}>
            {copied ? "Copied" : "Copy"}
          </button>
          <button className="btn btn-accent" onClick={download} disabled={!payload?.script}>
            Download .bat
          </button>
        </div>
      </div>
    </div>
  );
}
