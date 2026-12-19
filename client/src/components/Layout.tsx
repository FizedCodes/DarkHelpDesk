import { NavLink, Outlet } from "react-router-dom";
import type { SshRouteMode } from "../types";
import { useHosts } from "./HostContext";
import { HostPicker } from "./HostPicker";
import { useRelay } from "./RelayContext";
import { RouteSelector } from "./RouteSelector";

const links = [
  { to: "/", label: "Fleet" },
  { to: "/console", label: "Console" },
  { to: "/desktop", label: "Remote Desktop" },
  { to: "/files", label: "Files" },
  { to: "/processes", label: "Processes" },
  { to: "/network", label: "Network" },
  { to: "/tunnel", label: "LAN Tunnel" },
  { to: "/logs", label: "Live Logs" },
  { to: "/archives", label: "Archives" },
  { to: "/settings", label: "Settings" },
];

export function Layout({
  onLogout,
  authEnabled,
  sshRoute,
  onRouteChange,
}: {
  onLogout: () => void;
  authEnabled: boolean;
  sshRoute: SshRouteMode;
  onRouteChange: (value: SshRouteMode) => void;
}) {
  const { hosts, selected, setHost } = useHosts();
  const { relayEnabled, toggleRelay } = useRelay();

  return (
    <div className="flex h-screen overflow-hidden">
      <aside className="flex h-screen w-[230px] shrink-0 flex-col border-r border-[var(--line)] bg-[#10141b]">
        <div className="px-5 py-5">
          <div className="text-xs uppercase tracking-[0.22em] text-[var(--accent)]">Lab Panel</div>
          <div className="mt-1 text-xl font-semibold">DarkHelpDesk</div>
          <div className="mt-1 text-xs text-[var(--muted)]">ZeroTier SSH fleet</div>
        </div>
        <nav className="min-h-0 flex-1 space-y-1 overflow-y-auto px-3 pb-3">
          {links.map((link) => (
            <NavLink
              key={link.to}
              to={selected ? `${link.to}?host=${encodeURIComponent(selected.id)}` : link.to}
              end={link.to === "/"}
              className={({ isActive }) =>
                `block whitespace-nowrap rounded-lg px-3 py-2 text-sm ${isActive ? "bg-[#1b2733] text-white" : "text-[var(--muted)] hover:bg-[#171d27] hover:text-white"}`
              }
            >
              {link.label}
            </NavLink>
          ))}
        </nav>
        {authEnabled ? (
          <div className="px-4 pb-4">
            <button className="btn w-full" onClick={onLogout}>
              Lock dashboard
            </button>
          </div>
        ) : null}
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] bg-[#10141b]/95 px-4 py-3 md:px-6">
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <div>
              <div className="text-[10px] uppercase tracking-[0.16em] text-[var(--muted)]">Client PC</div>
              <HostPicker hosts={hosts} selected={selected} onChange={setHost} />
            </div>
            {selected?.status?.online ? <span className="badge badge-online">Online</span> : selected ? <span className="badge badge-offline">Offline</span> : null}
            {selected?.status?.activeRouteLabel ? <span className="badge">via {selected.status.activeRouteLabel}</span> : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              className={`badge ${relayEnabled ? "badge-online" : ""}`}
              onClick={() => void toggleRelay()}
              title="Relay / Low-Data Mode"
            >
              {relayEnabled ? "Relay / Low-Data ON" : "Relay / Low-Data OFF"}
            </button>
            <RouteSelector value={sshRoute} onChange={onRouteChange} />
          </div>
        </header>
        <main className="min-h-0 min-w-0 flex-1 overflow-auto p-4 md:p-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
