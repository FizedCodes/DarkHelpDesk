import { useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { api } from "../api";
import type { DeviceIdentity } from "../types";
import { useHosts } from "./HostContext";
import { HostPicker } from "./HostPicker";
import { LogDrawer } from "./LogDrawer";
import { useRelay } from "./RelayContext";
import { useSilent } from "./SilentContext";
import { readSidebarCollapsed, writeSidebarCollapsed } from "../desktopUi";
import { APP_VERSION } from "../appVersion";
import { featureFlags } from "../featureFlags";
import { LIVE_SESSION_RETURN_LABEL, shouldKeepDesktopMounted, shouldShowLiveSessionReturn, shouldShowMiniPlayer } from "../keepSession";
import { DesktopPage } from "../pages/DesktopPage";
import { DesktopMiniPlayer } from "./DesktopMiniPlayer";
import { useDesktopSession } from "./DesktopSessionContext";
import { ToolsDockProvider } from "./ToolsDockContext";
import { MobileShell } from "./mobile/MobileShell";
import { useMobileShell } from "./useMobileShell";

const links = [
  { to: "/", label: "Fleet" },
  { to: "/desktop", label: "Remote Desktop" },
  { to: "/files", label: "Files" },
  { to: "/processes", label: "Processes" },
  { to: "/network", label: "Network" },
  { to: "/tunnel", label: "LAN Tunnel" },
  { to: "/archives", label: "Archives" },
  { to: "/settings", label: "Settings" },
];

export function Layout({
  onLogout,
  authEnabled,
  socks5Enabled,
}: {
  onLogout: () => void;
  authEnabled: boolean;
  socks5Enabled: boolean;
}) {
  const mobile = useMobileShell();
  if (mobile) {
    return (
      <ToolsDockProvider>
        <MobileShell authEnabled={authEnabled} socks5Enabled={socks5Enabled} onLogout={onLogout} />
      </ToolsDockProvider>
    );
  }
  return <DesktopLayout onLogout={onLogout} authEnabled={authEnabled} socks5Enabled={socks5Enabled} />;
}

function DesktopLayout({
  onLogout,
  authEnabled,
  socks5Enabled,
}: {
  onLogout: () => void;
  authEnabled: boolean;
  socks5Enabled: boolean;
}) {
  const { visibleHosts, selected, setHost } = useHosts();
  const { relayEnabled, toggleRelay } = useRelay();
  const { silentMode, toggleSilent } = useSilent();
  const { snapshot, theaterMode, setTheaterMode } = useDesktopSession();
  const location = useLocation();
  const onDesktop = location.pathname === "/desktop";
  const pathLabel = socks5Enabled ? "SOCKS5" : "Direct";
  const [device, setDevice] = useState<DeviceIdentity | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => readSidebarCollapsed());
  const [desktopKept, setDesktopKept] = useState(onDesktop);

  const toggleSidebar = () => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      writeSidebarCollapsed(next);
      setTheaterMode(next);
      return next;
    });
  };

  const exitTheater = () => {
    setSidebarCollapsed(false);
    writeSidebarCollapsed(false);
    setTheaterMode(false);
  };

  useEffect(() => {
    if (onDesktop) setDesktopKept(true);
  }, [onDesktop]);

  useEffect(() => {
    setSidebarCollapsed(theaterMode ? true : readSidebarCollapsed());
  }, [theaterMode]);

  useEffect(() => {
    setDevice(null);
    if (!selected?.status?.online) return;
    let cancelled = false;
    let inFlight = false;
    const load = () => {
      if (inFlight) return;
      inFlight = true;
      void api<{ device: DeviceIdentity }>(`/api/hosts/${selected.id}/device`)
        .then((data) => {
          if (!cancelled) setDevice(data.device);
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
        });
    };
    load();
    const timer = window.setInterval(load, 120000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [selected?.id, selected?.status?.online]);

  const compactChrome = theaterMode && onDesktop;
  const keepDesktop = shouldKeepDesktopMounted({
    keepSession: featureFlags().keepSession,
    desktopKept,
    live: snapshot.live,
    onDesktop,
  });
  const showReturn = shouldShowLiveSessionReturn({
    keepSession: featureFlags().keepSession,
    live: snapshot.live,
    onDesktop,
  });

  return (
    <ToolsDockProvider>
      <div className={`flex h-screen flex-col overflow-hidden md:flex-row ${compactChrome ? "theater-mode" : ""} ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}>
        <aside className={`relative flex w-full shrink-0 flex-col border-b border-[var(--line)] bg-[#10141b] md:h-screen md:border-b-0 md:border-r ${sidebarCollapsed ? "md:hidden" : "md:w-[230px]"}`}>
        <div className="px-5 py-4 md:py-5">
          <div className="text-xs uppercase tracking-[0.22em] text-[var(--accent)]">Lab Panel</div>
          <div className="mt-1 text-xl font-semibold">DarkHelpDesk</div>
          {featureFlags().viewerLayout ? (
            <div
              className="mt-0.5 text-[11px] text-[var(--muted)]"
              title={snapshot.streamerHash ? `Streamer ${snapshot.streamerVersion ?? APP_VERSION}/${snapshot.streamerHash}` : `DarkHelpDesk ${APP_VERSION}`}
            >
              {APP_VERSION}
            </div>
          ) : null}
          <div className="mt-1 text-xs text-[var(--muted)]">ZeroTier SSH fleet</div>
          {showReturn ? (
            <Link
              className="mt-2 inline-flex rounded-md border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--accent)]"
              to={selected ? `/desktop?host=${encodeURIComponent(selected.id)}` : "/desktop"}
            >
              {LIVE_SESSION_RETURN_LABEL}
            </Link>
          ) : null}
        </div>
        <nav className="flex gap-1 overflow-x-auto px-3 pb-3 md:min-h-0 md:flex-1 md:flex-col md:space-y-1 md:overflow-y-auto">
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
        <button className="sidebar-edge-toggle hidden md:flex" onClick={toggleSidebar} aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}>
          {sidebarCollapsed ? "›" : "‹"}
        </button>
      </aside>
      <div className={`flex min-h-0 min-w-0 flex-1 flex-col ${onDesktop && !compactChrome ? "rd-page-scroll overflow-y-auto" : ""}`}>
        <header className={`${onDesktop && !compactChrome ? "relative" : "sticky top-0"} z-20 flex flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] bg-[#10141b]/95 px-4 py-3 md:px-6 ${compactChrome ? "theater-header" : ""}`}>
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <button className="btn text-xs" onClick={toggleSidebar}>
              {sidebarCollapsed ? "Show Sidebar" : "Hide Sidebar"}
            </button>
            {compactChrome ? null : (
              <>
                <div>
                  <div className="text-[10px] uppercase tracking-[0.16em] text-[var(--muted)]">Client PC</div>
                  <HostPicker hosts={visibleHosts} selected={selected} onChange={setHost} />
                </div>
                {selected?.status?.online ? (
                  <span className="badge badge-online">
                    Online
                    {selected.status.latencyMs != null ? ` · ${Math.round(selected.status.latencyMs)} ms` : ""}
                  </span>
                ) : selected ? (
                  <span className="badge badge-offline">Offline</span>
                ) : null}
                {device ? <span className="badge">{device.kind}</span> : null}
                {device?.kind === "Laptop" && device.battery.present ? (
                  <span className="badge">
                    {device.battery.percent ?? "—"}%
                    {device.battery.charging ? " · Charging" : device.battery.pluggedIn ? " · Plugged in" : " · On battery"}
                  </span>
                ) : null}
                <span className="badge">via {selected?.status?.activeRouteLabel ?? pathLabel}</span>
                {showReturn ? (
                  <Link className="badge" to={selected ? `/desktop?host=${encodeURIComponent(selected.id)}` : "/desktop"}>
                    {LIVE_SESSION_RETURN_LABEL}
                  </Link>
                ) : null}
              </>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              className={`badge ${relayEnabled ? "badge-online" : ""}`}
              onClick={() => void toggleRelay()}
              title="Low-Data Mode"
            >
              {relayEnabled ? "Low-Data ON" : "Low-Data OFF"}
            </button>
            <button
              className={`badge ${silentMode ? "badge-online" : ""}`}
              onClick={() => void toggleSilent()}
              title="Silent ON runs all actions and uploads invisibly in the background with zero popups. Silent OFF keeps the visible DarkHelpDesk Repair console."
            >
              {silentMode ? "Silent ON" : "Silent OFF"}
            </button>
          </div>
        </header>
        <main className={`min-w-0 ${onDesktop && !compactChrome ? "overflow-visible" : "min-h-0 flex-1 overflow-auto"} ${compactChrome ? "p-1" : onDesktop ? "p-0" : "p-4 md:p-6"}`}>
          {keepDesktop ? (
            <div className={onDesktop ? (compactChrome ? "h-full" : "min-h-full") : "hidden"} aria-hidden={!onDesktop}>
              <DesktopPage persist />
            </div>
          ) : null}
          {onDesktop ? null : <Outlet />}
        </main>
      </div>
      {sidebarCollapsed ? (
        <button className="theater-exit" onClick={exitTheater} aria-label="Exit theater mode and show sidebar">
          ›
        </button>
      ) : null}
        <DesktopMiniPlayer visible={shouldShowMiniPlayer({ keepSession: featureFlags().keepSession, live: snapshot.live, onDesktop })} />
        <LogDrawer />
      </div>
    </ToolsDockProvider>
  );
}
