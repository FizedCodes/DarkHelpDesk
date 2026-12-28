export interface HotkeyBinding {
  key: string;
  alt: boolean;
  shift: boolean;
  ctrl: boolean;
  meta: boolean;
}

export const DEFAULT_VIEW_ONLY_HOTKEY: HotkeyBinding = {
  key: "v",
  alt: true,
  shift: true,
  ctrl: false,
  meta: false,
};

const STORAGE_KEY = "dhd.viewOnlyHotkey";

export function loadViewOnlyHotkey(): HotkeyBinding {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_VIEW_ONLY_HOTKEY };
    const parsed = JSON.parse(raw) as Partial<HotkeyBinding>;
    if (!parsed.key) return { ...DEFAULT_VIEW_ONLY_HOTKEY };
    return {
      key: String(parsed.key).toLowerCase(),
      alt: Boolean(parsed.alt),
      shift: Boolean(parsed.shift),
      ctrl: Boolean(parsed.ctrl),
      meta: Boolean(parsed.meta),
    };
  } catch {
    return { ...DEFAULT_VIEW_ONLY_HOTKEY };
  }
}

export function saveViewOnlyHotkey(binding: HotkeyBinding): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(binding));
}

export function formatHotkey(binding: HotkeyBinding, mac = isMac()): string {
  const parts: string[] = [];
  if (binding.ctrl) parts.push(mac ? "Control" : "Ctrl");
  if (binding.alt) parts.push(mac ? "Option" : "Alt");
  if (binding.shift) parts.push("Shift");
  if (binding.meta) parts.push(mac ? "Command" : "Win");
  parts.push(binding.key.length === 1 ? binding.key.toUpperCase() : binding.key);
  return parts.join("+");
}

export function hotkeyFromEvent(event: KeyboardEvent): HotkeyBinding | null {
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (["Shift", "Control", "Alt", "Meta", "AltGraph"].includes(event.key)) return null;
  return {
    key,
    alt: event.altKey,
    shift: event.shiftKey,
    ctrl: event.ctrlKey,
    meta: event.metaKey,
  };
}

export function matchesHotkey(event: KeyboardEvent, binding: HotkeyBinding): boolean {
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  return (
    key === binding.key &&
    event.altKey === binding.alt &&
    event.shiftKey === binding.shift &&
    event.ctrlKey === binding.ctrl &&
    event.metaKey === binding.meta
  );
}

export function isMac(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
}
