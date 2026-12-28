export const MAC_CTRL_SHORTCUTS = ["c", "v", "x", "a", "z", "y", "f", "s", "w", "t", "r", "l"] as const;

export const WHEEL_PIXELS_PER_NOTCH = 48;
export const WHEEL_MAX_DELTA = 480;
export const WHEEL_LINE_DELTA = 120;

export function isMacViewer(
  nav: { platform?: string; userAgent?: string; userAgentData?: { platform?: string } } | undefined = typeof navigator === "undefined"
    ? undefined
    : (navigator as Navigator & { userAgentData?: { platform?: string } }),
): boolean {
  if (!nav) return false;
  const hinted = nav.userAgentData?.platform ?? "";
  if (/mac/i.test(hinted)) return true;
  return /Mac|iPhone|iPad/.test(nav.platform ?? "") || /Mac OS X/.test(nav.userAgent ?? "");
}

export function isMacCtrlShortcut(key: string): boolean {
  return (MAC_CTRL_SHORTCUTS as readonly string[]).includes(key.length === 1 ? key.toLowerCase() : key);
}

export interface MappedViewerKey {
  key: string;
  remapMetaToCtrl: boolean;
  pasteShortcut: boolean;
}

export function mapViewerKeyEvent(
  event: { key: string; metaKey: boolean; ctrlKey: boolean },
  mac = isMacViewer(),
): MappedViewerKey {
  const letter = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const remapMetaToCtrl = mac && event.metaKey && isMacCtrlShortcut(letter);
  const pasteShortcut = letter === "v" && (event.ctrlKey || remapMetaToCtrl);
  if (remapMetaToCtrl && (event.key === "Meta" || event.key === "OS")) {
    return { key: "Control", remapMetaToCtrl: true, pasteShortcut: false };
  }
  return { key: event.key, remapMetaToCtrl, pasteShortcut };
}

export function createWheelScaler(): {
  consume: (deltaY: number, deltaMode: number) => number;
  reset: () => void;
} {
  let pixelAcc = 0;
  return {
    consume: (deltaY: number, deltaMode: number) => {
      if (!Number.isFinite(deltaY) || deltaY === 0) return 0;
      if (deltaMode === 1 || deltaMode === 2) {
        pixelAcc = 0;
        return deltaY > 0 ? -WHEEL_LINE_DELTA : WHEEL_LINE_DELTA;
      }
      pixelAcc += deltaY;
      const raw = Math.trunc((-pixelAcc / WHEEL_PIXELS_PER_NOTCH) * WHEEL_LINE_DELTA);
      if (raw === 0) return 0;
      const capped = Math.max(-WHEEL_MAX_DELTA, Math.min(WHEEL_MAX_DELTA, raw));
      pixelAcc += (capped / WHEEL_LINE_DELTA) * WHEEL_PIXELS_PER_NOTCH;
      return capped;
    },
    reset: () => {
      pixelAcc = 0;
    },
  };
}

export function shouldShowUnmutePrompt(state: string): boolean {
  return state === "suspended" || state === "interrupted";
}

export function primaryMonitorId(monitors: Array<{ id: string; primary?: boolean }>): string {
  return monitors.find((item) => item.primary)?.id ?? monitors[0]?.id ?? "all";
}
