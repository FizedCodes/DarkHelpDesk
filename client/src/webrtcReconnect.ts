export const RECONNECT_BACKOFF_MS = [500, 1000, 2000, 4000, 8000] as const;
export const MAX_RECONNECT_ATTEMPTS = RECONNECT_BACKOFF_MS.length;
export const RECONNECT_DEBOUNCE_MS = 250;
export const HEALTHY_RESET_MS = 20_000;

export type ReconnectReason = "stall" | "disconnect" | "error" | "session-gone";
export const VIEWER_REPLACED_CODE = 4009;
export const VIEWER_REPLACED_REASON = "replaced by another viewer";
export const VIEWER_REPLACED_MESSAGE = "Another viewer took over this session";

export function isViewerReplaced(options: { type?: string; code?: number }): boolean {
  return options.type === "replaced" || options.code === VIEWER_REPLACED_CODE;
}

export interface ReconnectClock {
  now: () => number;
  schedule: (fn: () => void, ms: number) => number;
  cancel: (id: number) => void;
}

export interface ReconnectControllerOptions {
  maxAttempts?: number;
  backoffMs?: readonly number[];
  debounceMs?: number;
  healthyResetMs?: number;
  clock?: ReconnectClock;
  closeViewer: () => void;
  startViewer: (generation: number, reason: ReconnectReason) => Promise<void> | void;
  startFreshSession?: () => Promise<void> | void;
  onStalled: () => void;
  onExhausted: () => void;
  onLive?: () => void;
  unlimited?: boolean;
}

export interface ReconnectController {
  generation: () => number;
  attempts: () => number;
  isCurrent: (generation: number) => boolean;
  begin: () => number;
  noteLive: (generation: number) => boolean;
  requestReconnect: (reason: ReconnectReason, generation?: number) => void;
  cancelPending: () => void;
  markReplaced: () => void;
  dispose: () => void;
}

const defaultClock: ReconnectClock = {
  now: () => Date.now(),
  schedule: (fn, ms) => window.setTimeout(fn, ms) as unknown as number,
  cancel: (id) => window.clearTimeout(id),
};

export function reconnectBackoffMs(attempt: number, backoffMs: readonly number[] = RECONNECT_BACKOFF_MS): number {
  if (attempt <= 0) return backoffMs[0] ?? 500;
  return backoffMs[Math.min(attempt, backoffMs.length) - 1] ?? backoffMs[backoffMs.length - 1] ?? 4000;
}

export function createReconnectController(options: ReconnectControllerOptions): ReconnectController {
  const maxAttempts = options.maxAttempts ?? MAX_RECONNECT_ATTEMPTS;
  const backoffMs = options.backoffMs ?? RECONNECT_BACKOFF_MS;
  const debounceMs = options.debounceMs ?? RECONNECT_DEBOUNCE_MS;
  const healthyResetMs = options.healthyResetMs ?? HEALTHY_RESET_MS;
  const clock = options.clock ?? defaultClock;

  let generation = 0;
  let attempts = 0;
  let pending: number | null = null;
  let healthyTimer: number | null = null;
  let lastTriggerAt = 0;
  let disposed = false;
  let inFlight = false;
  let generationLive = false;
  let needFresh = false;
  let replaced = false;

  const cancelPending = () => {
    if (pending == null) return;
    clock.cancel(pending);
    pending = null;
  };

  const cancelHealthy = () => {
    if (healthyTimer == null) return;
    clock.cancel(healthyTimer);
    healthyTimer = null;
  };

  const closeViewer = () => {
    options.closeViewer();
  };

  const runReconnect = async (reason: ReconnectReason) => {
    if (disposed) return;
    closeViewer();
    generation += 1;
    const gen = generation;
    generationLive = false;
    cancelHealthy();
    inFlight = true;
    try {
      const startFresh = Boolean(options.startFreshSession) && (reason === "session-gone" || needFresh);
      if (startFresh) {
        needFresh = false;
        await options.startFreshSession?.();
        return;
      }
      await options.startViewer(gen, reason);
    } finally {
      inFlight = false;
    }
  };

  return {
    generation: () => generation,
    attempts: () => attempts,
    isCurrent: (value) => !disposed && value === generation,
    begin: () => {
      disposed = false;
      replaced = false;
      cancelPending();
      cancelHealthy();
      attempts = 0;
      generationLive = false;
      needFresh = false;
      generation += 1;
      return generation;
    },
    noteLive: (value) => {
      if (disposed || value !== generation) return false;
      const firstLive = !generationLive;
      generationLive = true;
      needFresh = false;
      cancelPending();
      if (firstLive) {
        cancelHealthy();
        healthyTimer = clock.schedule(() => {
          healthyTimer = null;
          if (!disposed && generationLive) attempts = 0;
        }, healthyResetMs);
      }
      options.onLive?.();
      return true;
    },
    requestReconnect: (reason, value) => {
      if (disposed || replaced) return;
      if (value != null && value !== generation) return;
      const now = clock.now();
      if (pending != null && now - lastTriggerAt < debounceMs) return;
      if (inFlight && now - lastTriggerAt < debounceMs) return;
      lastTriggerAt = now;
      if (!generationLive && attempts >= 1) needFresh = true;
      generationLive = false;
      cancelHealthy();
      if (reason === "session-gone") needFresh = true;
      if (!options.unlimited && attempts >= maxAttempts) {
        cancelPending();
        closeViewer();
        options.onExhausted();
        return;
      }
      attempts += 1;
      options.onStalled();
      cancelPending();
      const delay = reconnectBackoffMs(attempts, backoffMs);
      pending = clock.schedule(() => {
        pending = null;
        void runReconnect(reason);
      }, delay);
    },
    cancelPending,
    markReplaced: () => {
      replaced = true;
      cancelPending();
      cancelHealthy();
    },
    dispose: () => {
      disposed = true;
      cancelPending();
      cancelHealthy();
      closeViewer();
      generation += 1;
    },
  };
}
