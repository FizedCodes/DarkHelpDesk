export const CONSOLE_SCROLL_LINE_PX = 16;
export const CONSOLE_MOMENTUM_FRICTION = 0.92;
export const CONSOLE_MOMENTUM_MIN_VELOCITY = 0.02;

export interface ConsoleScrollState {
  remainderPx: number;
  velocity: number;
  lastY: number;
  lastAt: number;
  dragged: boolean;
}

export function createConsoleScrollState(): ConsoleScrollState {
  return { remainderPx: 0, velocity: 0, lastY: 0, lastAt: 0, dragged: false };
}

/** Convert a vertical finger drag into whole terminal lines, keeping the leftover pixels. */
export function consumeConsoleDrag(state: ConsoleScrollState, dy: number, linePx = CONSOLE_SCROLL_LINE_PX): number {
  state.remainderPx += dy;
  const lines = Math.trunc(state.remainderPx / linePx);
  state.remainderPx -= lines * linePx;
  if (Math.abs(dy) > 0) state.dragged = true;
  return lines;
}

export function noteConsoleDragSample(state: ConsoleScrollState, y: number, at: number): void {
  if (state.lastAt > 0) {
    const dt = Math.max(1, at - state.lastAt);
    state.velocity = (y - state.lastY) / dt;
  }
  state.lastY = y;
  state.lastAt = at;
}

export function stepConsoleMomentum(state: ConsoleScrollState, dtMs: number, linePx = CONSOLE_SCROLL_LINE_PX): number {
  if (Math.abs(state.velocity) < CONSOLE_MOMENTUM_MIN_VELOCITY) {
    state.velocity = 0;
    return 0;
  }
  const dy = state.velocity * dtMs;
  state.velocity *= CONSOLE_MOMENTUM_FRICTION;
  return consumeConsoleDrag(state, dy, linePx);
}

export function shouldSuppressConsoleClick(state: ConsoleScrollState): boolean {
  return state.dragged;
}
