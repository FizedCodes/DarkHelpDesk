import { useEffect, useState } from "react";
import { Outlet, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  isMobileToolPath,
  MOBILE_HUB_TABS,
  mobileFleetHref,
  mobileHubHref,
  mobileHubTabFromLocation,
  readMobileHubTab,
  writeMobileHubTab,
  type MobileHubTab,
} from "../../mobileShell";
import { useHosts } from "../HostContext";
import { useSilent } from "../SilentContext";
import { useDesktopSession } from "../DesktopSessionContext";
import { useIsMobileLandscape } from "../useMobileShell";
import { featureFlags } from "../../featureFlags";
import { LIVE_SESSION_RETURN_LABEL, shouldShowLiveSessionReturn } from "../../keepSession";
import { MobileConsoleTab } from "./MobileConsoleTab";
import { MobileDesktopTab } from "./MobileDesktopTab";
import { MobileFixesTab } from "./MobileFixesTab";
import { MobileToolsTab } from "./MobileToolsTab";

export function MobileHubScreen() {
  const { visibleHosts, selected, setHost } = useHosts();
  const { silentMode, toggleSilent } = useSilent();
  const { snapshot } = useDesktopSession();
  const location = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const queryHost = params.get("host") ?? "";
  const host = visibleHosts.find((item) => item.id === queryHost) ?? selected;
  const lastTab = readMobileHubTab();
  const tab = mobileHubTabFromLocation(location.pathname, location.search, lastTab);
  const toolPage = isMobileToolPath(location.pathname);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [desktopKept, setDesktopKept] = useState(tab === "desktop" && !toolPage);
  const [landscapeUi, setLandscapeUi] = useState(false);
  const landscape = useIsMobileLandscape();
  const landscapeTheater = landscape && tab === "desktop" && !toolPage && !landscapeUi;
  const latency = host?.status?.latencyMs != null ? `${Math.round(host.status.latencyMs)}ms` : null;
  const keepLiveDesktop = featureFlags().keepSession && snapshot.live;
  const showDesktop = Boolean(host && (desktopKept || keepLiveDesktop));
  const desktopActive = tab === "desktop" && !toolPage;
  const showReturn = shouldShowLiveSessionReturn({
    keepSession: featureFlags().keepSession,
    live: snapshot.live,
    onDesktop: desktopActive,
  });

  useEffect(() => {
    writeMobileHubTab(tab);
  }, [tab]);

  useEffect(() => {
    if (host && queryHost !== host.id) setHost(host.id);
  }, [host, queryHost, setHost]);

  useEffect(() => {
    if (tab === "desktop" && !toolPage) setDesktopKept(true);
  }, [tab, toolPage]);

  useEffect(() => {
    setDesktopKept(tab === "desktop" && !toolPage);
    // Reset the kept desktop session when switching PCs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host?.id]);

  useEffect(() => {
    if (!landscape || tab !== "desktop" || toolPage) setLandscapeUi(false);
  }, [landscape, tab, toolPage]);

  const goTab = (next: MobileHubTab) => {
    if (!host) return;
    writeMobileHubTab(next);
    navigate(mobileHubHref(host.id, next));
  };

  const goFleet = () => {
    navigate(mobileFleetHref(), { replace: true });
  };

  return (
    <div className={`mobile-shell mobile-shell-hub ${landscapeTheater ? "mobile-landscape-theater" : ""} ${landscape && landscapeUi && tab === "desktop" && !toolPage ? "mobile-landscape-ui" : ""}`}>
      <header className="mobile-topbar">
        <button className="mobile-fleet-back" onClick={goFleet}>
          {"< Fleet"}
        </button>
        <button className="mobile-host-chip" onClick={() => setSwitcherOpen(true)}>
          <span className={`mobile-status-dot ${host?.status?.online ? "is-online" : "is-offline"}`} />
          <span className="min-w-0 truncate">{host?.name ?? "No PC"}</span>
          {latency ? <span className="text-[11px] text-[var(--muted)]">{latency}</span> : null}
        </button>
        <button
          className={`mobile-silent-pill ${silentMode ? "is-on" : "is-off"}`}
          onClick={() => void toggleSilent()}
          title="Silent ON runs all actions and uploads invisibly in the background with zero popups. Silent OFF keeps the visible DarkHelpDesk Repair console."
        >
          Silent
        </button>
        {showReturn ? (
          <button className="mobile-silent-pill is-on" onClick={() => goTab("desktop")}>
            {LIVE_SESSION_RETURN_LABEL}
          </button>
        ) : null}
      </header>

      <main className={`mobile-main ${tab === "console" || tab === "desktop" ? "mobile-main-fill" : ""}`}>
        {showDesktop ? (
          <MobileDesktopTab
            host={host!}
            active={desktopActive}
            landscapeTheater={landscapeTheater}
            landscapeUi={landscapeUi}
            onToggleLandscapeUi={() => setLandscapeUi((prev) => !prev)}
          />
        ) : null}
        {!host ? <div className="panel p-6 text-[var(--muted)]">Add a PC from Fleet to open the control hub.</div> : null}
        {host && toolPage ? (
          <div className="mobile-tab-view">
            <button className="btn mb-3 text-xs" onClick={() => goTab("tools")}>
              {"< Tools"}
            </button>
            <Outlet />
          </div>
        ) : null}
        {host && !toolPage && tab === "fixes" ? (
          <div className="mobile-tab-view">
            <MobileFixesTab host={host} />
          </div>
        ) : null}
        {host && !toolPage && tab === "console" ? (
          <div className="mobile-tab-view flex min-h-0 flex-1 flex-col">
            <MobileConsoleTab host={host} pathname={location.pathname} search={location.search} />
          </div>
        ) : null}
        {host && !toolPage && tab === "tools" ? (
          <div className="mobile-tab-view">
            <MobileToolsTab host={host} />
          </div>
        ) : null}
      </main>

      <nav className="mobile-bottom-nav" aria-label="PC controls">
        {MOBILE_HUB_TABS.map((item) => (
          <button
            key={item.id}
            className={`mobile-bottom-tab ${tab === item.id ? "is-active" : ""}`}
            onClick={() => goTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>

      {switcherOpen ? (
        <div className="mobile-sheet" onClick={() => setSwitcherOpen(false)}>
          <div className="mobile-sheet-card" onClick={(event) => event.stopPropagation()}>
            <div className="mb-3 font-semibold">Switch PC</div>
            <div className="grid gap-2">
              {visibleHosts.map((item) => (
                <button
                  key={item.id}
                  className={`btn flex items-center justify-between ${item.id === host?.id ? "btn-accent" : ""}`}
                  onClick={() => {
                    setHost(item.id);
                    setSwitcherOpen(false);
                    navigate(mobileHubHref(item.id, tab));
                  }}
                >
                  <span>{item.name}</span>
                  <span className="text-xs text-[var(--muted)]">{item.status?.online ? "Online" : "Offline"}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
