import { useEffect, useState } from "react";
import { Navigate, Route, Routes, useSearchParams } from "react-router-dom";
import { api } from "./api";
import { ConfirmProvider } from "./components/ConfirmDialog";
import { DesktopSessionProvider } from "./components/DesktopSessionContext";
import { HostProvider } from "./components/HostContext";
import { Layout } from "./components/Layout";
import { RelayProvider } from "./components/RelayContext";
import { SilentProvider } from "./components/SilentContext";
import { ToolsDockRedirect } from "./components/ToolsDockRedirect";
import { ArchivesPage } from "./pages/ArchivesPage";
import { DesktopPage } from "./pages/DesktopPage";
import { FilesPage } from "./pages/FilesPage";
import { FleetPage } from "./pages/FleetPage";
import { LoginPage } from "./pages/LoginPage";
import { NetworkPage } from "./pages/NetworkPage";
import { ProcessesPage } from "./pages/ProcessesPage";
import { SettingsPage } from "./pages/SettingsPage";
import { TunnelPage } from "./pages/TunnelPage";
import type { AppSettings } from "./types";
import { mergeFeatureFlags, readFeatureFlagsFromSearch, setFeatureFlags, type FeatureFlags } from "./featureFlags";

export default function App() {
  const [ready, setReady] = useState(false);
  const [authEnabled, setAuthEnabled] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [socks5Enabled, setSocks5Enabled] = useState(false);
  const [params] = useSearchParams();
  const popout = params.get("popout") === "1";

  const refreshAuth = async () => {
    const status = await api<{ enabled: boolean; authenticated: boolean }>("/api/auth/status");
    setAuthEnabled(status.enabled);
    setAuthenticated(status.authenticated);
    if (!status.enabled || status.authenticated) {
      const settings = await api<AppSettings>("/api/settings");
      setSocks5Enabled(settings.socks5Enabled ?? false);
      setFeatureFlags(readFeatureFlagsFromSearch());
      try {
        const tools = await api<{ featureFlags?: Partial<FeatureFlags> }>("/api/webrtc/tools");
        if (tools.featureFlags) setFeatureFlags(mergeFeatureFlags(readFeatureFlagsFromSearch(), tools.featureFlags));
      } catch {
        // Flags stay at query/default values if the tools endpoint is unavailable.
      }
    }
    setReady(true);
  };

  useEffect(() => {
    void refreshAuth();
  }, []);

  if (!ready) {
    return <div className="flex min-h-screen items-center justify-center text-[var(--muted)]">Loading DarkHelpDesk...</div>;
  }

  if (authEnabled && !authenticated) {
    return <LoginPage onSuccess={() => void refreshAuth()} />;
  }

  return (
    <ConfirmProvider>
      <HostProvider>
        <RelayProvider>
        <SilentProvider>
        <DesktopSessionProvider>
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
                  socks5Enabled={socks5Enabled}
                  onLogout={() => {
                    void api("/api/auth/logout", { method: "POST" }).then(() => refreshAuth());
                  }}
                />
              }
            >
              <Route path="/" element={<FleetPage />} />
              <Route path="/console" element={<ToolsDockRedirect mode="console" />} />
              <Route path="/desktop" element={<div className="hidden" />} />
              <Route path="/files" element={<FilesPage />} />
              <Route path="/processes" element={<ProcessesPage />} />
              <Route path="/network" element={<NetworkPage />} />
              <Route path="/tunnel" element={<TunnelPage />} />
              <Route path="/logs" element={<ToolsDockRedirect mode="logs" />} />
              <Route path="/archives" element={<ArchivesPage />} />
              <Route path="/settings" element={<SettingsPage onSettingsSaved={() => void refreshAuth()} />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Route>
          </Routes>
        )}
        </DesktopSessionProvider>
        </SilentProvider>
        </RelayProvider>
      </HostProvider>
    </ConfirmProvider>
  );
}
