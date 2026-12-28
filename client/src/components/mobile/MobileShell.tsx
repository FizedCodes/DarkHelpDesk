import { useLocation, useSearchParams } from "react-router-dom";
import { mobileScreenFromLocation } from "../../mobileShell";
import { MobileFleetScreen } from "./MobileFleetScreen";
import { MobileHubScreen } from "./MobileHubScreen";

export function MobileShell({
  authEnabled,
  onLogout,
}: {
  authEnabled: boolean;
  socks5Enabled: boolean;
  onLogout: () => void;
}) {
  const location = useLocation();
  const [params] = useSearchParams();
  const screen = mobileScreenFromLocation(location.pathname, params.toString() ? `?${params.toString()}` : location.search);

  if (screen === "fleet") {
    return <MobileFleetScreen authEnabled={authEnabled} onLogout={onLogout} />;
  }
  return <MobileHubScreen />;
}
