export const LIVE_SESSION_RETURN_LABEL = "Live session — return";

export function shouldKeepDesktopMounted(options: {
  keepSession: boolean;
  desktopKept: boolean;
  live: boolean;
  onDesktop: boolean;
}): boolean {
  if (options.onDesktop || options.desktopKept) return true;
  return options.keepSession ? options.live || options.desktopKept : options.live;
}

export function shouldPauseDecodeWhileAway(options: {
  keepSession: boolean;
  onDesktopRoute: boolean;
  documentHidden: boolean;
}): boolean {
  if (!options.keepSession) return false;
  return options.documentHidden || !options.onDesktopRoute;
}

export function shouldShowLiveSessionReturn(options: {
  keepSession: boolean;
  live: boolean;
  onDesktop: boolean;
}): boolean {
  return options.keepSession && options.live && !options.onDesktop;
}

export function shouldShowMiniPlayer(options: {
  keepSession: boolean;
  live: boolean;
  onDesktop: boolean;
}): boolean {
  if (options.keepSession) return false;
  return options.live && !options.onDesktop;
}
