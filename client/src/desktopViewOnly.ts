/** Desktop route, pop-out, and the mobile Desktop tab all own the live viewer. */
export function isDesktopViewerRoute(options: { popout?: boolean; mobile?: boolean; pathname: string }): boolean {
  return Boolean(options.popout || options.mobile || options.pathname === "/desktop");
}

export function shouldEnterMiniPlayer(options: {
  persist: boolean;
  mobile?: boolean;
  onDesktopRoute: boolean;
  status: string;
}): boolean {
  if (!options.persist || options.mobile) return false;
  return !options.onDesktopRoute && (options.status === "Live" || options.status === "Stalled");
}

export function sessionViewOnly(options: { viewOnly: boolean; miniPlayerActive: boolean }): boolean {
  return options.viewOnly || options.miniPlayerActive;
}
