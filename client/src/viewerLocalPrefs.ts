export const ADV_STATISTICS_STORAGE_KEY = "dhd.advStatistics";
export const ZOOM_WHEEL_MODIFIER_STORAGE_KEY = "dhd.zoomWheelModifier";
export const ZOOM_BINDINGS_STORAGE_KEY = "dhd.zoomBindings";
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

export type ZoomBindAction = "in" | "out" | "reset" | "mode";

export interface ZoomBinding {
  kind: "key" | "mouse";
  key?: string;
  button?: number;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
}

export interface ZoomBindings {
  in: ZoomBinding;
  out: ZoomBinding;
  reset: ZoomBinding | null;
  mode: ZoomBinding | null;
}

export const DEFAULT_ZOOM_BINDINGS: ZoomBindings = {
  in: { kind: "key", key: "=", ctrl: true, alt: false, shift: false, meta: false },
  out: { kind: "key", key: "-", ctrl: true, alt: false, shift: false, meta: false },
  reset: { kind: "key", key: "0", ctrl: true, alt: false, shift: false, meta: false },
  mode: null,
};

function normalizeBinding(raw: unknown): ZoomBinding | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Partial<ZoomBinding>;
  if (value.kind === "mouse" && Number.isInteger(value.button)) {
    return { kind: "mouse", button: Number(value.button), ctrl: Boolean(value.ctrl), alt: Boolean(value.alt), shift: Boolean(value.shift), meta: Boolean(value.meta) };
  }
  if (value.kind === "key" && typeof value.key === "string" && value.key) {
    return { kind: "key", key: value.key, ctrl: Boolean(value.ctrl), alt: Boolean(value.alt), shift: Boolean(value.shift), meta: Boolean(value.meta) };
  }
  return null;
}

export function readZoomBindings(storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage): ZoomBindings {
  const raw = storage?.getItem(ZOOM_BINDINGS_STORAGE_KEY);
  if (!raw) return { ...DEFAULT_ZOOM_BINDINGS, in: { ...DEFAULT_ZOOM_BINDINGS.in }, out: { ...DEFAULT_ZOOM_BINDINGS.out }, reset: DEFAULT_ZOOM_BINDINGS.reset ? { ...DEFAULT_ZOOM_BINDINGS.reset } : null, mode: null };
  try {
    const parsed = JSON.parse(raw) as Partial<ZoomBindings>;
    return {
      in: normalizeBinding(parsed.in) ?? { ...DEFAULT_ZOOM_BINDINGS.in },
      out: normalizeBinding(parsed.out) ?? { ...DEFAULT_ZOOM_BINDINGS.out },
      reset: parsed.reset === null ? null : (normalizeBinding(parsed.reset) ?? (DEFAULT_ZOOM_BINDINGS.reset ? { ...DEFAULT_ZOOM_BINDINGS.reset } : null)),
      mode: parsed.mode === null || parsed.mode === undefined ? null : normalizeBinding(parsed.mode),
    };
  } catch {
    return readZoomBindings(null);
  }
}

export function writeZoomBindings(bindings: ZoomBindings, storage: Pick<Storage, "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage): void {
  storage?.setItem(ZOOM_BINDINGS_STORAGE_KEY, JSON.stringify(bindings));
}

export function zoomBindingLabel(binding: ZoomBinding | null): string {
  if (!binding) return "Unbound";
  const parts: string[] = [];
  if (binding.ctrl) parts.push("Ctrl");
  if (binding.alt) parts.push("Alt");
  if (binding.shift) parts.push("Shift");
  if (binding.meta) parts.push("Meta");
  if (binding.kind === "mouse") {
    const button = binding.button ?? 0;
    parts.push(button === 3 ? "Mouse 4" : button === 4 ? "Mouse 5" : `Mouse ${button + 1}`);
  } else {
    parts.push(binding.key === " " ? "Space" : (binding.key ?? ""));
  }
  return parts.join("+");
}

export function bindingFromKeyboard(event: { key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): ZoomBinding | null {
  if (event.key === "Control" || event.key === "Alt" || event.key === "Shift" || event.key === "Meta" || event.key === "Escape") return null;
  return { kind: "key", key: event.key, ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey };
}

export function bindingFromMouse(event: { button: number; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): ZoomBinding {
  return { kind: "mouse", button: event.button, ctrl: event.ctrlKey, alt: event.altKey, shift: event.shiftKey, meta: event.metaKey };
}

function modifiersMatch(binding: ZoomBinding, event: { ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): boolean {
  return binding.ctrl === event.ctrlKey && binding.alt === event.altKey && binding.shift === event.shiftKey && binding.meta === event.metaKey;
}

export function zoomActionForKeyboard(
  event: { key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean },
  bindings: ZoomBindings,
  controlMode: boolean,
): ZoomBindAction | null {
  if (controlMode) return null;
  const key = event.key;
  const matches = (binding: ZoomBinding | null) => binding?.kind === "key" && modifiersMatch(binding, event) && (binding.key === key || (binding.key === "=" && (key === "+" || key === "Add")) || (binding.key === "-" && (key === "_" || key === "Subtract")));
  if (matches(bindings.in)) return "in";
  if (matches(bindings.out)) return "out";
  if (matches(bindings.reset)) return "reset";
  if (matches(bindings.mode)) return "mode";
  return null;
}

export function zoomActionForMouse(
  event: { button: number; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean },
  bindings: ZoomBindings,
  controlMode: boolean,
): ZoomBindAction | null {
  if (controlMode) return null;
  const matches = (binding: ZoomBinding | null) => binding?.kind === "mouse" && binding.button === event.button && modifiersMatch(binding, event);
  if (matches(bindings.in)) return "in";
  if (matches(bindings.out)) return "out";
  if (matches(bindings.reset)) return "reset";
  if (matches(bindings.mode)) return "mode";
  return null;
}

export function zoomBindingUsesMouseButton(bindings: ZoomBindings, button: number): boolean {
  return [bindings.in, bindings.out, bindings.reset, bindings.mode].some((binding) => binding?.kind === "mouse" && binding.button === button);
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