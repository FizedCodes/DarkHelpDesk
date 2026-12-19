import { useEffect, useState } from "react";
import { Navigate, Route, Routes, useSearchParams } from "react-router-dom";
import { api } from "./api";
import { ConfirmProvider } from "./components/ConfirmDialog";
import { HostProvider } from "./components/HostContext";
import { Layout } from "./components/Layout";
import { RelayProvider } from "./components/RelayContext";
import { ArchivesPage } from "./pages/ArchivesPage";
import { ConsolePage } from "./pages/ConsolePage";
import { DesktopPage } from "./pages/DesktopPage";
import { FilesPage } from "./pages/FilesPage";
import { FleetPage } from "./pages/FleetPage";
import { LoginPage } from "./pages/LoginPage";
import { LogsPage } from "./pages/LogsPage";
import { NetworkPage } from "./pages/NetworkPage";
import { ProcessesPage } from "./pages/ProcessesPage";
import { SettingsPage } from "./pages/SettingsPage";
import { TunnelPage } from "./pages/TunnelPage";
import type { AppSettings, SshRouteMode } from "./types";

export default function App() {
  const [ready, setReady] = useState(false);
  const [authEnabled, setAuthEnabled] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [sshRoute, setSshRoute] = useState<SshRouteMode>("auto");
  const [params] = useSearchParams();
  const popout = params.get("popout") === "1";

  const refreshAuth = async () => {
    const status = await api<{ enabled: boolean; authenticated: boolean }>("/api/auth/status");
    setAuthEnabled(status.enabled);
    setAuthenticated(status.authenticated);
    if (!status.enabled || status.authenticated) {
      const settings = await api<AppSettings>("/api/settings");
      setSshRoute(settings.sshRoute ?? "auto");
    }
    setReady(true);
  };

  useEffect(() => {
    void refreshAuth();
  }, []);

  const changeRoute = async (value: SshRouteMode) => {
    const result = await api<{ sshRoute: SshRouteMode }>("/api/settings/ssh-route", {
      method: "PUT",
      body: JSON.stringify({ sshRoute: value }),
    });
    setSshRoute(result.sshRoute);
  };

  if (!ready) {
    return <div className="flex min-h-screen items-center justify-center text-[var(--muted)]">Loading DarkHelpDesk...</div>;
  }

  if (authEnabled && !authenticated) {
    return <LoginPage onSuccess={() => void refreshAuth()} />;
  }

  return (
    <ConfirmProvider>
      <HostProvider>
        <RelayProvider sshRoute={sshRoute}>
        {popout ? (
          <div className="h-screen overflow-hidden bg-[var(--bg)] p-3">
            <DesktopPage popout />
          </div>
        ) : (
          <Routes>
            <Route
              element={
                <Layout
                  authEnabled={authEnabled}
                  sshRoute={sshRoute}
                  onRouteChange={(value) => void changeRoute(value)}
                  onLogout={() => {
                    void api("/api/auth/logout", { method: "POST" }).then(() => refreshAuth());
                  }}
                />
              }
            >
              <Route path="/" element={<FleetPage />} />
              <Route path="/console" element={<ConsolePage />} />
              <Route path="/desktop" element={<DesktopPage />} />
              <Route path="/files" element={<FilesPage />} />
              <Route path="/processes" element={<ProcessesPage />} />
              <Route path="/network" element={<NetworkPage />} />
              <Route path="/tunnel" element={<TunnelPage />} />
              <Route path="/logs" element={<LogsPage />} />
              <Route path="/archives" element={<ArchivesPage />} />
              <Route path="/settings" element={<SettingsPage sshRoute={sshRoute} onRouteChange={(value) => void changeRoute(value)} />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Route>
          </Routes>
        )}
        </RelayProvider>
      </HostProvider>
    </ConfirmProvider>
  );
}
