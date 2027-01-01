import { useLayoutEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { mobileHubHref, readMobileShellWidth, readQueryHost } from "../mobileShell";
import { writePendingToolsDock, type ToolsDockMode } from "../toolsDock";
import { useToolsDock } from "./ToolsDockContext";

export function ToolsDockRedirect({ mode }: { mode: ToolsDockMode }) {
  const { openDock } = useToolsDock();
  const location = useLocation();
  const navigate = useNavigate();

  useLayoutEffect(() => {
    if (readMobileShellWidth()) {
      const host = readQueryHost(location.search);
      const href = host ? mobileHubHref(host, "console", { consoleMode: mode }) : `/?tab=console&consoleMode=${mode}`;
      const search = href.includes("?") ? href.slice(href.indexOf("?")) : "";
      navigate({ pathname: "/", search }, { replace: true });
      return;
    }
    writePendingToolsDock(mode);
    openDock(mode);
    navigate({ pathname: "/", search: location.search }, { replace: true });
  }, [location.search, mode, navigate, openDock]);

  return null;
}
