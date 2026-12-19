import { useState, type FormEvent } from "react";
import type { FriendHost, HostInput, HostRouteOverride, SshRouteId } from "../types";
import { hostToInput } from "../types";

const empty: HostInput = {
  name: "",
  hostname: "",
  zerotierIp: "10.241.",
  sshUsername: "",
  sshPort: 22,
  sshKeyPath: "",
  notes: "",
  routes: {
    lab: { host: "10.241.", port: 22 },
    grokbot: { host: "127.0.0.1", port: 2201 },
  },
  routeOverride: "inherit",
  primaryRoute: "lab",
  autoFailover: true,
};

export function HostForm({
  initial,
  onCancel,
  onSave,
}: {
  initial?: FriendHost;
  onCancel: () => void;
  onSave: (input: HostInput) => Promise<void>;
}) {
  const [form, setForm] = useState<HostInput>(initial ? hostToInput(initial) : empty);
  const [grokbotEnabled, setGrokbotEnabled] = useState(Boolean(initial?.routes.grokbot));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const set = <K extends keyof HostInput>(key: K, value: HostInput[K]) => setForm((prev) => ({ ...prev, [key]: value }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const labHost = form.routes.lab.host.trim() || form.zerotierIp;
      const labPort = Number(form.routes.lab.port) || Number(form.sshPort) || 22;
      await onSave({
        ...form,
        sshPort: Number(form.sshPort) || 22,
        routes: {
          lab: { host: labHost, port: labPort },
          grokbot: grokbotEnabled
            ? {
                host: form.routes.grokbot?.host.trim() || "127.0.0.1",
                port: Number(form.routes.grokbot?.port) || 2201,
              }
            : null,
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4">
      <form className="panel max-h-[90vh] w-full max-w-2xl overflow-auto p-5" onSubmit={submit}>
        <h2 className="text-lg font-semibold">{initial?.id ? "Edit friend PC" : "Add friend PC"}</h2>
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <label className="text-sm">
            Friendly name
            <input className="input mt-1" value={form.name} onChange={(e) => set("name", e.target.value)} required />
          </label>
          <label className="text-sm">
            Hostname
            <input className="input mt-1" value={form.hostname} onChange={(e) => set("hostname", e.target.value)} required />
          </label>
          <label className="text-sm">
            ZeroTier IP
            <input
              className="input mt-1 mono"
              value={form.zerotierIp}
              onChange={(e) => {
                const zerotierIp = e.target.value;
                setForm((prev) => ({
                  ...prev,
                  zerotierIp,
                  routes: { ...prev.routes, lab: { ...prev.routes.lab, host: prev.routes.lab.host === prev.zerotierIp ? zerotierIp : prev.routes.lab.host } },
                }));
              }}
              required
            />
          </label>
          <label className="text-sm">
            SSH username
            <input className="input mt-1" value={form.sshUsername} onChange={(e) => set("sshUsername", e.target.value)} required />
          </label>
          <label className="text-sm">
            SSH port
            <input className="input mt-1" type="number" value={form.sshPort} onChange={(e) => set("sshPort", Number(e.target.value))} />
          </label>
          <label className="text-sm md:col-span-2">
            SSH private key path on Lab
            <input className="input mt-1 mono" value={form.sshKeyPath} onChange={(e) => set("sshKeyPath", e.target.value)} required />
          </label>
          <label className="text-sm">
            Lab route host
            <input
              className="input mt-1 mono"
              value={form.routes.lab.host}
              onChange={(e) => set("routes", { ...form.routes, lab: { ...form.routes.lab, host: e.target.value } })}
            />
          </label>
          <label className="text-sm">
            Lab route port
            <input
              className="input mt-1"
              type="number"
              value={form.routes.lab.port}
              onChange={(e) => set("routes", { ...form.routes, lab: { ...form.routes.lab, port: Number(e.target.value) } })}
            />
          </label>
          <label className="flex items-center gap-2 text-sm md:col-span-2">
            <input type="checkbox" checked={grokbotEnabled} onChange={(e) => setGrokbotEnabled(e.target.checked)} />
            Enable Grok Bot reverse-forward route
          </label>
          {grokbotEnabled ? (
            <>
              <label className="text-sm">
                Grok Bot route host
                <input
                  className="input mt-1 mono"
                  value={form.routes.grokbot?.host ?? "127.0.0.1"}
                  onChange={(e) =>
                    set("routes", {
                      ...form.routes,
                      grokbot: { host: e.target.value, port: form.routes.grokbot?.port ?? 2201 },
                    })
                  }
                />
              </label>
              <label className="text-sm">
                Grok Bot route port
                <input
                  className="input mt-1"
                  type="number"
                  value={form.routes.grokbot?.port ?? 2201}
                  onChange={(e) =>
                    set("routes", {
                      ...form.routes,
                      grokbot: { host: form.routes.grokbot?.host ?? "127.0.0.1", port: Number(e.target.value) },
                    })
                  }
                />
              </label>
            </>
          ) : null}
          <label className="text-sm">
            Per-host route override
            <select
              className="input mt-1"
              value={form.routeOverride}
              onChange={(e) => set("routeOverride", e.target.value as HostRouteOverride)}
            >
              <option value="inherit">Inherit global SSH Host</option>
              <option value="auto">Auto (Failover)</option>
              <option value="grokbot">Grok Bot</option>
              <option value="lab">Lab</option>
            </select>
          </label>
          <label className="text-sm">
            Primary route for Auto
            <select
              className="input mt-1"
              value={form.primaryRoute}
              onChange={(e) => set("primaryRoute", e.target.value as SshRouteId)}
            >
              <option value="lab">Lab</option>
              <option value="grokbot">Grok Bot</option>
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm md:col-span-2">
            <input type="checkbox" checked={form.autoFailover} onChange={(e) => set("autoFailover", e.target.checked)} />
            Auto failover to the secondary route when the primary is unreachable
          </label>
          <label className="text-sm md:col-span-2">
            Notes
            <textarea className="input mt-1 min-h-20" value={form.notes} onChange={(e) => set("notes", e.target.value)} />
          </label>
        </div>
        {error ? <p className="mt-3 text-sm text-[var(--danger)]">{error}</p> : null}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn btn-accent" disabled={saving}>
            {saving ? "Saving..." : "Save"}
          </button>
        </div>
      </form>
    </div>
  );
}
