import { useLayoutEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { writePendingToolsDock, type ToolsDockMode } from "../toolsDock";
import { useToolsDock } from "./ToolsDockContext";

export function ToolsDockRedirect({ mode }: { mode: ToolsDockMode }) {
  const { openDock } = useToolsDock();
  const location = useLocation();
  const navigate = useNavigate();

  useLayoutEffect(() => {
    writePendingToolsDock(mode);
    openDock(mode);
    navigate({ pathname: "/", search: location.search }, { replace: true });
  }, [location.search, mode, navigate, openDock]);

  return null;
}
