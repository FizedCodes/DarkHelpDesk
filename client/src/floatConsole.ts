export const FLOAT_CONSOLE_KEY = "dhd.floatConsole";
export const FLOAT_CONSOLE_MIN_WIDTH = 320;
export const FLOAT_CONSOLE_MIN_HEIGHT = 220;
export const FLOAT_CONSOLE_HEADER_HEIGHT = 48;
export const FLOAT_CONSOLE_MARGIN = 8;
export const FLOAT_CONSOLE_DEFAULT_WIDTH = 640;
export const FLOAT_CONSOLE_DEFAULT_HEIGHT = 420;

export type FloatConsoleEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

export interface FloatConsoleRect {
  x: number;
  y: number;
  width: number;
  height: number;
  minimized: boolean;
}

export interface FloatConsoleViewport {
  width: number;
  height: number;
}

export function defaultFloatConsoleRect(viewport: FloatConsoleViewport): FloatConsoleRect {
  const width = Math.min(FLOAT_CONSOLE_DEFAULT_WIDTH, Math.max(FLOAT_CONSOLE_MIN_WIDTH, viewport.width - FLOAT_CONSOLE_MARGIN * 2));
  const height = Math.min(FLOAT_CONSOLE_DEFAULT_HEIGHT, Math.max(FLOAT_CONSOLE_MIN_HEIGHT, viewport.height - 120));
  return clampFloatConsoleRect(
    {
      x: viewport.width - width - 24,
      y: viewport.height - height - 80,
      width,
      height,
      minimized: false,
    },
    viewport,
  );
}

export function clampFloatConsoleRect(rect: FloatConsoleRect, viewport: FloatConsoleViewport): FloatConsoleRect {
  const maxWidth = Math.max(FLOAT_CONSOLE_MIN_WIDTH, viewport.width - FLOAT_CONSOLE_MARGIN * 2);
  const maxHeight = Math.max(FLOAT_CONSOLE_MIN_HEIGHT, viewport.height - FLOAT_CONSOLE_MARGIN * 2);
  const width = Math.min(maxWidth, Math.max(FLOAT_CONSOLE_MIN_WIDTH, Number.isFinite(rect.width) ? rect.width : FLOAT_CONSOLE_DEFAULT_WIDTH));
  const restoredHeight = Math.min(maxHeight, Math.max(FLOAT_CONSOLE_MIN_HEIGHT, Number.isFinite(rect.height) ? rect.height : FLOAT_CONSOLE_DEFAULT_HEIGHT));
  const height = rect.minimized ? FLOAT_CONSOLE_HEADER_HEIGHT : restoredHeight;
  const maxX = Math.max(FLOAT_CONSOLE_MARGIN, viewport.width - width - FLOAT_CONSOLE_MARGIN);
  const maxY = Math.max(FLOAT_CONSOLE_MARGIN, viewport.height - height - FLOAT_CONSOLE_MARGIN);
  const x = Math.min(maxX, Math.max(FLOAT_CONSOLE_MARGIN, Number.isFinite(rect.x) ? rect.x : FLOAT_CONSOLE_MARGIN));
  const y = Math.min(maxY, Math.max(FLOAT_CONSOLE_MARGIN, Number.isFinite(rect.y) ? rect.y : FLOAT_CONSOLE_MARGIN));
  return { x, y, width, height: restoredHeight, minimized: Boolean(rect.minimized) };
}

export function visibleFloatConsoleRect(rect: FloatConsoleRect, viewport: FloatConsoleViewport): FloatConsoleRect {
  const clamped = clampFloatConsoleRect(rect, viewport);
  if (!clamped.minimized) return clamped;
  return { ...clamped, height: FLOAT_CONSOLE_HEADER_HEIGHT };
}

export function moveFloatConsoleRect(rect: FloatConsoleRect, dx: number, dy: number, viewport: FloatConsoleViewport): FloatConsoleRect {
  return clampFloatConsoleRect({ ...rect, x: rect.x + dx, y: rect.y + dy }, viewport);
}

export function resizeFloatConsoleRect(
  rect: FloatConsoleRect,
  edge: FloatConsoleEdge,
  dx: number,
  dy: number,
  viewport: FloatConsoleViewport,
): FloatConsoleRect {
  if (rect.minimized) return clampFloatConsoleRect(rect, viewport);
  let { x, y, width, height } = rect;
  if (edge.includes("e")) width += dx;
  if (edge.includes("s")) height += dy;
  if (edge.includes("w")) {
    x += dx;
    width -= dx;
  }
  if (edge.includes("n")) {
    y += dy;
    height -= dy;
  }
  if (width < FLOAT_CONSOLE_MIN_WIDTH) {
    if (edge.includes("w")) x -= FLOAT_CONSOLE_MIN_WIDTH - width;
    width = FLOAT_CONSOLE_MIN_WIDTH;
  }
  if (height < FLOAT_CONSOLE_MIN_HEIGHT) {
    if (edge.includes("n")) y -= FLOAT_CONSOLE_MIN_HEIGHT - height;
    height = FLOAT_CONSOLE_MIN_HEIGHT;
  }
  return clampFloatConsoleRect({ x, y, width, height, minimized: false }, viewport);
}

export function readFloatConsoleRect(
  viewport: FloatConsoleViewport,
  storage: Pick<Storage, "getItem"> = localStorage,
): FloatConsoleRect {
  try {
    const raw = storage.getItem(FLOAT_CONSOLE_KEY);
    if (!raw) return defaultFloatConsoleRect(viewport);
    const parsed = JSON.parse(raw) as Partial<FloatConsoleRect>;
    return clampFloatConsoleRect(
      {
        x: Number(parsed.x),
        y: Number(parsed.y),
        width: Number(parsed.width),
        height: Number(parsed.height),
        minimized: Boolean(parsed.minimized),
      },
      viewport,
    );
  } catch {
    return defaultFloatConsoleRect(viewport);
  }
}

export function writeFloatConsoleRect(
  rect: FloatConsoleRect,
  viewport: FloatConsoleViewport,
  storage: Pick<Storage, "setItem"> = localStorage,
): FloatConsoleRect {
  const next = clampFloatConsoleRect(rect, viewport);
  try {
    storage.setItem(FLOAT_CONSOLE_KEY, JSON.stringify(next));
  } catch {
    // Ignore private-mode storage failures.
  }
  return next;
}

export function isConsoleInputTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) return false;
  return Boolean(target.closest(".log-drawer, .log-float, .terminal-pane, .xterm"));
}

export function shouldBlockRemoteKeyboard(target: EventTarget | null, active: EventTarget | null = typeof document === "undefined" ? null : document.activeElement): boolean {
  return isConsoleInputTarget(target) || isConsoleInputTarget(active);
}
