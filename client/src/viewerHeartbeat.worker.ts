const scope = self as unknown as {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage: (message: unknown) => void;
};

let timer: ReturnType<typeof setInterval> | null = null;

scope.onmessage = (event: MessageEvent) => {
  const data = event.data as { type?: string; intervalMs?: number } | string;
  const type = typeof data === "string" ? data : data?.type;
  if (type === "stop") {
    if (timer != null) clearInterval(timer);
    timer = null;
    return;
  }
  if (type !== "start") return;
  if (timer != null) clearInterval(timer);
  const intervalMs = typeof data === "object" && data.intervalMs ? data.intervalMs : 1000;
  timer = setInterval(() => {
    scope.postMessage({ type: "tick", at: Date.now() });
  }, intervalMs);
};
