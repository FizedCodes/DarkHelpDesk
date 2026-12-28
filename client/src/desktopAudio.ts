let shared: AudioContext | null = null;

export function audioContextNeedsResume(state: string): boolean {
  return state === "suspended" || state === "interrupted";
}

function preferPlaybackAudioSession(): void {
  try {
    const session = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
    if (session) session.type = "playback";
  } catch {
    // Safari audioSession is optional and may throw outside a user gesture.
  }
}

function playSilentUnlockBuffer(ctx: AudioContext): void {
  try {
    const buffer = ctx.createBuffer(1, 1, 22050);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start(0);
  } catch {
    // Ignore unlock playback failures; resume() still runs below.
  }
}

export function unlockDesktopAudio(): AudioContext {
  preferPlaybackAudioSession();
  if (!shared) shared = new AudioContext();
  playSilentUnlockBuffer(shared);
  if (audioContextNeedsResume(shared.state)) void shared.resume();
  return shared;
}

export function desktopAudioState(): AudioContextState | "interrupted" | "missing" {
  return (shared?.state as AudioContextState | "interrupted" | undefined) ?? "missing";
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
