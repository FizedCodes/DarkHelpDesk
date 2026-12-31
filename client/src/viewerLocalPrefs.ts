export const ADV_STATISTICS_STORAGE_KEY = "dhd.advStatistics";
export const ZOOM_WHEEL_MODIFIER_STORAGE_KEY = "dhd.zoomWheelModifier";
export const STAGE_HEIGHT_BY_VIEWPORT_KEY = "dhd.stageHeightByViewport";

export type ZoomWheelModifier = "ctrl" | "alt" | "shift" | "ctrlAlt" | "none";

export const DEFAULT_ZOOM_WHEEL_MODIFIER: ZoomWheelModifier = "ctrl";

const ZOOM_MODIFIER_LABELS: Record<ZoomWheelModifier, string> = {
  ctrl: "Ctrl",
  alt: "Alt",
  shift: "Shift",
  ctrlAlt: "Ctrl+Alt",
  none: "None (zoom mode only)",
};

export function zoomWheelModifierLabel(modifier: ZoomWheelModifier): string {
  return ZOOM_MODIFIER_LABELS[modifier];
}

export const ZOOM_WHEEL_MODIFIER_OPTIONS: ZoomWheelModifier[] = ["ctrl", "alt", "shift", "ctrlAlt", "none"];

export function readAdvStatistics(storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage): boolean {
  const raw = storage?.getItem(ADV_STATISTICS_STORAGE_KEY);
  if (raw === "0" || raw === "false") return false;
  return true;
}

export function writeAdvStatistics(enabled: boolean, storage: Pick<Storage, "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage): void {
  storage?.setItem(ADV_STATISTICS_STORAGE_KEY, enabled ? "1" : "0");
}

export function readZoomWheelModifier(storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage): ZoomWheelModifier {
  const raw = storage?.getItem(ZOOM_WHEEL_MODIFIER_STORAGE_KEY);
  if (raw && ZOOM_WHEEL_MODIFIER_OPTIONS.includes(raw as ZoomWheelModifier)) return raw as ZoomWheelModifier;
  return DEFAULT_ZOOM_WHEEL_MODIFIER;
}

export function writeZoomWheelModifier(modifier: ZoomWheelModifier, storage: Pick<Storage, "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage): void {
  storage?.setItem(ZOOM_WHEEL_MODIFIER_STORAGE_KEY, modifier);
}

export function wheelZoomModifierActive(event: { ctrlKey: boolean; altKey: boolean; shiftKey: boolean }, modifier: ZoomWheelModifier, zoomMode: boolean): boolean {
  switch (modifier) {
    case "none":
      return zoomMode;
    case "ctrl":
      return event.ctrlKey || zoomMode;
    case "alt":
      return event.altKey || zoomMode;
    case "shift":
      return event.shiftKey || zoomMode;
    case "ctrlAlt":
      return (event.ctrlKey && event.altKey) || zoomMode;
    default:
      return event.ctrlKey || zoomMode;
  }
}

export function viewportLayoutKey(width: number, height: number): string {
  return `${Math.max(0, Math.round(width))}x${Math.max(0, Math.round(height))}`;
}

export function readStageHeightForViewport(
  viewportWidth: number,
  viewportHeight: number,
  storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage,
): number {
  const raw = storage?.getItem(STAGE_HEIGHT_BY_VIEWPORT_KEY);
  if (!raw) return 0;
  try {
    const map = JSON.parse(raw) as Record<string, unknown>;
    const value = map[viewportLayoutKey(viewportWidth, viewportHeight)];
    const height = typeof value === "number" ? Math.round(value) : 0;
    return height > 0 ? height : 0;
  } catch {
    return 0;
  }
}

export function writeStageHeightForViewport(
  viewportWidth: number,
  viewportHeight: number,
  height: number,
  storage: Pick<Storage, "getItem" | "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage,
): void {
  const key = viewportLayoutKey(viewportWidth, viewportHeight);
  let map: Record<string, number> = {};
  try {
    map = JSON.parse(storage?.getItem(STAGE_HEIGHT_BY_VIEWPORT_KEY) ?? "{}") as Record<string, number>;
  } catch {
    map = {};
  }
  if (height > 0) map[key] = Math.round(height);
  else delete map[key];
  storage?.setItem(STAGE_HEIGHT_BY_VIEWPORT_KEY, JSON.stringify(map));
}

export function remoteKeysForZoomModifier(modifier: ZoomWheelModifier): string[] {
  switch (modifier) {
    case "ctrl":
      return ["Control"];
    case "alt":
      return ["Alt"];
    case "shift":
      return ["Shift"];
    case "ctrlAlt":
      return ["Control", "Alt"];
    default:
      return [];
  }
}