import { useState } from "react";
import { api } from "../api";
import type { OnboardInventory } from "../lanHost";
import type { FriendHost } from "../types";
import { ONBOARD_STAGES, StageLoader } from "./StageLoader";

type OnboardMode = "lan" | "zerotier" | "tailscale";

export function HeadlessOnboardModal({
  initialTarget = "",
  initialUsername = "Administrator",
  sshKeyPath = "",
  onClose,
  onLinked,
  onOpenConsole,
}: {
  initialTarget?: string;
  initialUsername?: string;
  sshKeyPath?: string;
  onClose: () => void;
  onLinked: () => Promise<void>;
  onOpenConsole: (host: FriendHost) => void;
}) {
  const [target, setTarget] = useState(initialTarget);
  const [username, setUsername] = useState(initialUsername || "Administrator");
  const [probing, setProbing] = useState(false);
  const [applying, setApplying] = useState<OnboardMode | null>(null);
  const [inventory, setInventory] = useState<OnboardInventory | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [host, setHost] = useState<FriendHost | null>(null);
  const [error, setError] = useState<string | null>(null);

  const probe = async () => {
    setProbing(true);
    setError(null);
    setHost(null);
    try {
      const data = await api<{ inventory: OnboardInventory; notes: string[] }>("/api/onboard/probe", {
        method: "POST",
        body: JSON.stringify({ target, username, sshKeyPath }),
      });
      setInventory(data.inventory);
      setNotes(data.notes ?? []);
      if (data.inventory.username) setUsername(data.inventory.username);
    } catch (err) {
      setInventory(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbing(false);
    }
  };

  const apply = async (mode: OnboardMode) => {
    if (!inventory) return;
    setApplying(mode);
    setError(null);
    try {
      const data = await api<{ host: FriendHost }>("/api/onboard/apply", {
        method: "POST",
        body: JSON.stringify({ target, username, sshKeyPath, mode, inventory }),
      });
      setHost(data.host);
      await onLinked();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(null);
    }
  };

  const consoleHost = host ?? (inventory?.existingHostId ? ({ id: inventory.existingHostId } as FriendHost) : null);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-label="Headless Onboard">
      <div className="panel max-h-[90vh] w-full max-w-2xl overflow-auto p-5">
        <div className="mb-3 flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Headless Onboard</h2>
            <p className="text-sm text-[var(--muted)]">Probe a pending PC, then link LAN, ZeroTier, or Tailscale from the dashboard.</p>
          </div>
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          <label className="text-sm">
            LAN IP or temporary tunnel
            <input
              className="input mt-1 mono"
              value={target}
              onChange={(event) => setTarget(event.target.value)}
              placeholder="192.168.5.20:22 or xxxx.a.free.pinggy.link:12345"
            />
          </label>
          <label className="text-sm">
            SSH username
            <input className="input mt-1" value={username} onChange={(event) => setUsername(event.target.value)} />
          </label>
        </div>
        <div className="mt-3">
          <button className="btn btn-accent" onClick={() => void probe()} disabled={probing || !target.trim() || !username.trim()}>
            {probing ? "Probing..." : "Probe PC"}
          </button>
        </div>
        <StageLoader active={probing || applying != null} stages={ONBOARD_STAGES} detail={applying ? "Linking the pending PC" : "Reading the pending PC"} />
        {error ? <p className="mt-3 text-sm text-[var(--danger)]">{error}</p> : null}
        {inventory ? (
          <div className="mt-4 grid gap-3">
            <div className="rounded-lg border border-[var(--line)] px-3 py-2 text-sm">
              <div className="font-medium">{inventory.hostname || "Pending PC"}</div>
              <div className="mono text-xs text-[var(--muted)]">
                {inventory.username || username} · LAN {inventory.lanIp || "none"}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {notes.map((note) => (
                <span key={note} className="badge badge-online">
                  {note}
                </span>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              <button className="btn btn-accent" onClick={() => void apply("lan")} disabled={applying != null}>
                Link LAN (30-Day Expiry)
              </button>
              <button className="btn" onClick={() => void apply("zerotier")} disabled={applying != null}>
                Link ZeroTier
              </button>
              <button className="btn" onClick={() => void apply("tailscale")} disabled={applying != null}>
                Link Tailscale
              </button>
              <button className="btn" onClick={() => consoleHost && onOpenConsole(consoleHost)} disabled={!consoleHost}>
                Open Temp Console
              </button>
            </div>
            {host ? <p className="text-sm text-[var(--muted)]">Linked {host.name} at {host.zerotierIp}.</p> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
