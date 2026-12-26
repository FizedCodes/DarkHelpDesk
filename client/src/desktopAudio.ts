let shared: AudioContext | null = null;

export function unlockDesktopAudio(): AudioContext {
  if (!shared) shared = new AudioContext();
  if (shared.state === "suspended") void shared.resume();
  return shared;
}

export function desktopAudioState(): AudioContextState | "missing" {
  return shared?.state ?? "missing";
}

export function desktopAudioContext(): AudioContext | null {
  return shared;
}
