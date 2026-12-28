import { useEffect, useState } from "react";
import { api } from "../api";
import { loadLogCorner, saveLogCorner, type LogCorner } from "../components/LogDrawer";
import { useRelay } from "../components/RelayContext";
import type { AppSettings } from "../types";

export function SettingsPage({ onSettingsSaved }: { onSettingsSaved?: () => void }) {
  const { relayEnabled, setRelayMode } = useRelay();
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [socksEnabled, setSocksEnabled] = useState(false);
  const [socksHost, setSocksHost] = useState("127.0.0.1");
  const [socksPort, setSocksPort] = useState(1080);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [networkId, setNetworkId] = useState("");
  const [token, setToken] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [logCorner, setLogCorner] = useState<LogCorner>(() => loadLogCorner());

  const load = async () => {
    const data = await api<AppSettings>("/api/settings");
    setSettings(data);
    setSocksEnabled(data.socks5Enabled);
    setSocksHost(data.socks5Host);
    setSocksPort(data.socks5Port);
    setNetworkId(data.zerotierNetworkId);
    if (data.socks5Enabled) setAdvancedOpen(true);
  };

  useEffect(() => {
    void load();
  }, []);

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
    ["ZeroTier path", settings.socks5Enabled ? "Custom SOCKS5 proxy" : "Direct (native ZeroTier)"],
  ];

  const saveSocks = async () => {
    setError(null);
    try {
      await api("/api/settings/socks5", {
        method: "PUT",
        body: JSON.stringify({ enabled: socksEnabled, host: socksHost, port: socksPort }),
      });
      setNotice(socksEnabled ? "Custom SOCKS5 proxy saved." : "Direct ZeroTier path saved.");
      await load();
      onSettingsSaved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const saveZeroTier = async () => {
    setError(null);
    try {
      await api("/api/settings/zerotier", {
        method: "PUT",
        body: JSON.stringify({ networkId, apiToken: token }),
      });
      setToken("");
      setNotice("ZeroTier discovery settings saved. The API token is stored locally and never shown again.");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div>
      <h1 className="text-2xl font-semibold">Settings</h1>
      <p className="mb-4 text-sm text-[var(--muted)]">Runtime values come from .env on the Lab host. Restart DarkHelpDesk after edits.</p>
      {notice ? <p className="mb-3 text-sm text-[var(--ok)]">{notice}</p> : null}
      {error ? <p className="mb-3 text-sm text-[var(--danger)]">{error}</p> : null}
      <div className="panel mb-4 hidden p-4 md:block">
        <div className="mb-2 text-sm font-medium">Console & Live Logs button corner</div>
        <p className="mb-3 text-sm text-[var(--muted)]">The floating Console & Live Logs arrow can sit in any corner so the dock stays reachable from every page.</p>
        <div className="flex flex-wrap gap-2">
          {(["bottom-right", "bottom-left", "top-right", "top-left"] as const).map((corner) => (
            <button
              key={corner}
              className={`btn ${logCorner === corner ? "btn-accent" : ""}`}
              onClick={() => {
                saveLogCorner(corner);
                setLogCorner(corner);
                window.dispatchEvent(new Event("dhd-log-corner"));
              }}
            >
              {corner}
            </button>
          ))}
        </div>
      </div>
      <div className="panel mb-4 p-4">
        <div className="mb-2 text-sm font-medium">Low-Data Mode</div>
        <p className="mb-3 text-sm text-[var(--muted)]">
          Default is OFF. When ON, screenshots use quality-85 JPEG, Remote Desktop starts at Quality 4, VNC binaries stay cached in %TEMP%\DarkHelpDesk-VNC\, and the Processes load bar polls every 10s. Use this for PCs on weak Wi-Fi/NAT or when managing over LTE.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button className={`btn ${!relayEnabled ? "btn-accent" : ""}`} onClick={() => void setRelayMode("off")}>
            OFF
          </button>
          <button className={`btn ${relayEnabled ? "btn-accent" : ""}`} onClick={() => void setRelayMode("on")}>
            ON
          </button>
          <span className={`badge ${relayEnabled ? "badge-online" : ""}`}>{relayEnabled ? "Currently ON" : "Currently OFF"}</span>
        </div>
      </div>
      <div className="panel mb-4 p-4">
        <div className="mb-2 text-sm font-medium">ZeroTier connection</div>
        <p className="text-sm text-[var(--muted)]">
          DarkHelpDesk connects directly to fleet <span className="mono">10.241.x.x:22</span> endpoints over native Windows ZeroTier on Lab. SOCKS5 stays off unless you enable a custom proxy below.
        </p>
      </div>
      <div className="panel mb-4 p-4">
        <button className="flex w-full items-center justify-between text-left" onClick={() => setAdvancedOpen((prev) => !prev)}>
          <span className="text-sm font-medium">Advanced: Custom SOCKS5 Proxy (Optional)</span>
          <span className="text-sm text-[var(--muted)]">{advancedOpen ? "Hide" : "Show"}</span>
        </button>
        {advancedOpen ? (
          <div className="mt-3">
            <p className="mb-3 text-sm text-[var(--muted)]">
              Default is OFF. Turn this on only when Lab must reach ZeroTier addresses through a local SOCKS5 proxy.
            </p>
            <label className="mb-3 flex items-center gap-2 text-sm">
              <input type="checkbox" checked={socksEnabled} onChange={(e) => setSocksEnabled(e.target.checked)} />
              Enable custom SOCKS5 proxy
            </label>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="text-sm">
                SOCKS5 host
                <input className="input mt-1 mono" value={socksHost} onChange={(e) => setSocksHost(e.target.value)} />
              </label>
              <label className="text-sm">
                SOCKS5 port
                <input className="input mt-1" type="number" value={socksPort} onChange={(e) => setSocksPort(Number(e.target.value))} />
              </label>
            </div>
            <button className="btn btn-accent mt-3" onClick={() => void saveSocks()}>
              Save proxy
            </button>
          </div>
        ) : null}
      </div>
      <div className="panel mb-4 p-4">
        <div className="mb-2 text-sm font-medium">ZeroTier auto-discovery</div>
        <p className="mb-3 text-sm text-[var(--muted)]">
          Optional. The API token is stored in local dashboard config and is never returned to the browser or written to logs.
        </p>
        <div className="grid gap-3 md:grid-cols-2">
          <label className="text-sm">
            Network ID
            <input className="input mt-1 mono" value={networkId} onChange={(e) => setNetworkId(e.target.value)} />
          </label>
          <label className="text-sm">
            API token {settings.zerotierConfigured ? "(saved)" : ""}
            <input className="input mt-1" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={settings.zerotierConfigured ? "Leave blank to keep the saved token" : ""} />
          </label>
        </div>
        <button className="btn btn-accent mt-3" onClick={() => void saveZeroTier()}>
          Save ZeroTier
        </button>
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
