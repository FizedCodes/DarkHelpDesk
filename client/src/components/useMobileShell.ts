import { useEffect, useState } from "react";
import {
  MOBILE_LANDSCAPE_MEDIA_QUERY,
  MOBILE_SHELL_MEDIA_QUERY,
  readIsMobileLandscape,
  readIsMobileViewport,
} from "../mobileShell";

function subscribeViewport(sync: () => void): () => void {
  const media = window.matchMedia(MOBILE_SHELL_MEDIA_QUERY);
  const landscape = window.matchMedia(MOBILE_LANDSCAPE_MEDIA_QUERY);
  media.addEventListener("change", sync);
  landscape.addEventListener("change", sync);
  window.addEventListener("resize", sync);
  window.addEventListener("orientationchange", sync);
  return () => {
    media.removeEventListener("change", sync);
    landscape.removeEventListener("change", sync);
    window.removeEventListener("resize", sync);
    window.removeEventListener("orientationchange", sync);
  };
}

export function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(() => (typeof window === "undefined" ? false : readIsMobileViewport(window)));

  useEffect(() => {
    const sync = () => {
      const next = readIsMobileViewport(window);
      setMobile(next);
      document.documentElement.classList.toggle("dhd-mobile", next);
      document.documentElement.dataset.mobileShell = next ? "1" : "0";
    };
    sync();
    return subscribeViewport(sync);
  }, []);

  return mobile;
}

export function useMobileShell(): boolean {
  return useIsMobile();
}

export function useIsMobileLandscape(): boolean {
  const [landscape, setLandscape] = useState(() => (typeof window === "undefined" ? false : readIsMobileLandscape(window)));

  useEffect(() => {
    const sync = () => setLandscape(readIsMobileLandscape(window));
    sync();
    return subscribeViewport(sync);
  }, []);

  return landscape;
}
