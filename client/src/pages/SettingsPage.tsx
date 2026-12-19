import { useEffect, useState } from "react";
import { api } from "../api";
import { RouteSelector } from "../components/RouteSelector";
import type { AppSettings, SshRouteMode } from "../types";

export function SettingsPage({
  sshRoute,
  onRouteChange,
}: {
  sshRoute: SshRouteMode;
  onRouteChange: (value: SshRouteMode) => void;
}) {
  const [settings, setSettings] = useState<AppSettings | null>(null);

  useEffect(() => {
    void api<AppSettings>("/api/settings").then(setSettings);
  }, [sshRoute]);

  if (!settings) return <div className="text-[var(--muted)]">Loading settings...</div>;

  const rows: Array<[string, string]> = [
    ["Bind host", settings.bindHost],
    ["Port", String(settings.port)],
    ["Log root", settings.logRoot],
    ["Config path", settings.configPath],
    ["PIN auth", settings.authEnabled ? "Enabled" : "Disabled"],
    ["Probe interval", `${settings.probeIntervalMs} ms`],
    ["Probe timeout", `${settings.probeTimeoutMs} ms`],
    ["VNC tools directory", settings.vncToolsDir],
    ["Portable VNC binary", settings.vncToolsReady ? "Ready" : "Missing — see tools/vnc/README.md"],
    ["LAN tunnel ports", `${settings.tunnelPortStart}–${settings.tunnelPortEnd}`],
  ];

  return (
    <div>
      <h1 className="text-2xl font-semibold">Settings</h1>
      <p className="mb-4 text-sm text-[var(--muted)]">Runtime values come from .env on the Lab host. Restart DarkHelpDesk after edits.</p>
      <div className="panel mb-4 p-4">
        <div className="mb-2 text-sm font-medium">SSH Host / Route</div>
        <p className="mb-3 text-sm text-[var(--muted)]">
          Auto tries the host primary route first, then fails over. Grok Bot uses the reverse-forwarded local port. Lab uses the direct ZeroTier or jump endpoint.
        </p>
        <RouteSelector value={sshRoute} onChange={onRouteChange} />
      </div>
      <div className="panel divide-y divide-[var(--line)]">
        {rows.map(([label, value]) => (
          <div key={label} className="flex flex-wrap justify-between gap-2 px-4 py-3">
            <div className="text-sm text-[var(--muted)]">{label}</div>
            <div className="mono text-sm">{value}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
