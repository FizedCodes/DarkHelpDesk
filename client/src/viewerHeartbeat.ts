export interface HeartbeatClock {
  start: (onTick: () => void) => void;
  stop: () => void;
  usingWorker: boolean;
}

export function startViewerHeartbeat(onTick: () => void, intervalMs = 1000): HeartbeatClock {
  let worker: Worker | null = null;
  let fallback: ReturnType<typeof setInterval> | null = null;
  const stop = () => {
    if (worker) {
      worker.postMessage({ type: "stop" });
      worker.terminate();
      worker = null;
    }
    if (fallback != null) {
      clearInterval(fallback);
      fallback = null;
    }
  };
  try {
    if (typeof Worker !== "undefined") {
      worker = new Worker(new URL("./viewerHeartbeat.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = () => onTick();
      worker.postMessage({ type: "start", intervalMs });
      return { start: () => undefined, stop, usingWorker: true };
    }
  } catch {
    worker = null;
  }
  fallback = setInterval(onTick, intervalMs);
  return { start: () => undefined, stop, usingWorker: false };
}
