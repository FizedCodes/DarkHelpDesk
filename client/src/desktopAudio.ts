let shared: AudioContext | null = null;

export function unlockDesktopAudio(): AudioContext {
  if (!shared) shared = new AudioContext();
  if (shared.state === "suspended") void shared.resume();
  return shared;
}

export function desktopAudioState(): AudioContextState | "missing" {
  return shared?.state ?? "missing";
}

export function subscribeDesktopAudioState(listener: () => void): () => void {
  const ctx = shared;
  if (!ctx) return () => undefined;
  ctx.addEventListener("statechange", listener);
  return () => ctx.removeEventListener("statechange", listener);
}

export function desktopAudioContext(): AudioContext | null {
  return shared;
}

export function closeDesktopAudio(): void {
  if (!shared) return;
  const ctx = shared;
  shared = null;
  void ctx.close().catch(() => undefined);
}
