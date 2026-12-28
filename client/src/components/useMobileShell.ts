import { useEffect, useState } from "react";
import { isMobileShellWidth } from "../mobileShell";

export function useMobileShell(): boolean {
  const [mobile, setMobile] = useState(() => (typeof window === "undefined" ? false : isMobileShellWidth(window.innerWidth)));

  useEffect(() => {
    const media = window.matchMedia("(max-width: 767px)");
    const sync = () => setMobile(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  return mobile;
}
