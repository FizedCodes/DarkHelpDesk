import { useState } from "react";
import type { FriendHost } from "../types";

const STEPS = [
  "Remove only the DarkTech SSH public key lines from administrators_authorized_keys and the user authorized_keys files.",
  "Remove DarkTech-SSH-LAN, DarkTech-SSH-ZT, and DarkTech-SSH-TS firewall rules (any DarkTech-SSH-* rule).",
  "Unregister the DarkTech-LAN-Expiry scheduled task and delete C:\\ProgramData\\DarkTech.",
  "Remove %TEMP%\\DarkHelpDesk-* temporary directories.",
  "Remove this PC from the fleet.",
];

interface UninstallResponse {
  ok?: boolean;
  error?: string;
  canRemoveOnly?: boolean;
}

export function RevokeSupportModal({
  host,
  onClose,
  onDone,
}: {
  host: FriendHost;
  onClose: () => void;
  onDone: () => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [canRemoveOnly, setCanRemoveOnly] = useState(false);

  const run = async (mode: "remote-and-remove" | "remove-only") => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/hosts/${host.id}/uninstall-support`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      const data = (await res.json()) as UninstallResponse;
      if (!res.ok || data.ok === false) {
        setError(data.error || `Request failed (${res.status})`);
        setCanRemoveOnly(Boolean(data.canRemoveOnly));
        setBusy(false);
        return;
      }
      await onDone();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setCanRemoveOnly(true);
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-label="Revoke / Uninstall">
      <div className="panel max-h-[90vh] w-full max-w-xl overflow-auto p-5">
        <h2 className="text-lg font-semibold">Revoke / Uninstall</h2>
        <p className="mt-2 text-sm text-[var(--muted)]">
          This cleans DarkTech support on the target PC over SSH with no visible windows, then deletes the fleet entry.
        </p>
        <p className="mono mt-2 text-xs text-[var(--muted)]">
          {host.name} · {host.hostname} · {host.zerotierIp}
        </p>
        <ol className="mt-3 list-decimal space-y-1 pl-5 text-sm">
          {STEPS.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        {error ? <p className="mt-3 text-sm text-[var(--danger)]">{error}</p> : null}
        {canRemoveOnly ? <p className="mt-2 text-sm text-[var(--warn)]">The target PC did not answer SSH. You can still remove the stale fleet entry.</p> : null}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn" onClick={() => void run("remove-only")} disabled={busy}>
            Remove from Fleet Only
          </button>
          <button className="btn btn-danger" onClick={() => void run("remote-and-remove")} disabled={busy}>
            {busy ? "Working..." : "Revoke on target PC"}
          </button>
        </div>
      </div>
    </div>
  );
}
