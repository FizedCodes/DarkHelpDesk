import { NavLink, Outlet } from "react-router-dom";
import type { SshRouteMode } from "../types";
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
  return (
    <div className="min-h-screen md:grid md:grid-cols-[230px_1fr]">
      <aside className="border-b border-[var(--line)] bg-[#10141b] md:border-b-0 md:border-r">
        <div className="px-5 py-5">
          <div className="text-xs uppercase tracking-[0.22em] text-[var(--accent)]">Lab Panel</div>
          <div className="mt-1 text-xl font-semibold">DarkHelpDesk</div>
          <div className="mt-1 text-xs text-[var(--muted)]">ZeroTier SSH fleet</div>
        </div>
        <nav className="flex gap-1 overflow-x-auto px-3 pb-3 md:block md:space-y-1">
          {links.map((link) => (
            <NavLink
              key={link.to}
              to={link.to}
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
      <div className="min-w-0">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] bg-[#10141b]/80 px-4 py-3 md:px-6">
          <div className="text-sm text-[var(--muted)]">SSH connections use the selected host route.</div>
          <RouteSelector value={sshRoute} onChange={onRouteChange} />
        </header>
        <main className="min-w-0 p-4 md:p-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
