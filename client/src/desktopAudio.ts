let shared: AudioContext | null = null;
let iosPlaybackEl: HTMLAudioElement | null = null;

export const SILENT_WAV_DATA_URI =
  "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAAB9AAACABAAZGF0YQAAAAA=";

export function audioContextNeedsResume(state: string): boolean {
  return state === "suspended" || state === "interrupted";
}

export function shouldUseHtmlAudioPlayback(
  userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent,
  maxTouchPoints = typeof navigator === "undefined" ? 0 : navigator.maxTouchPoints,
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
): boolean {
  const ua = userAgent || "";
  const touchPoints = Number.isFinite(maxTouchPoints) ? maxTouchPoints : 0;
  const iPhoneOrIPad = /iPhone|iPad|iPod/i.test(ua);
  const iPadOsDesktopUa = (/Macintosh/i.test(ua) || /MacIntel/i.test(platform || "")) && touchPoints > 1;
  const webkitSafari = /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|FxiOS|EdgiOS|OPiOS|Android/i.test(ua);
  return iPhoneOrIPad || iPadOsDesktopUa || webkitSafari;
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

export function iosPlaybackElement(): HTMLAudioElement | null {
  return iosPlaybackEl;
}

export function ensureIosPlaybackElement(doc: Document | undefined = typeof document === "undefined" ? undefined : document): HTMLAudioElement | null {
  if (!doc?.body) return iosPlaybackEl;
  if (iosPlaybackEl && iosPlaybackEl.isConnected) return iosPlaybackEl;
  const audio = doc.createElement("audio");
  audio.autoplay = true;
  audio.setAttribute("playsinline", "true");
  audio.setAttribute("webkit-playsinline", "true");
  audio.setAttribute("aria-hidden", "true");
  audio.preload = "auto";
  audio.controls = false;
  audio.style.cssText = "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;left:0;bottom:0;";
  doc.body.appendChild(audio);
  iosPlaybackEl = audio;
  return audio;
}

export function playHtmlAudioSync(audio: HTMLAudioElement | null): Promise<void> | void {
  if (!audio) return;
  try {
    const result = audio.play();
    if (result && typeof result.catch === "function") return result;
  } catch {
    // Autoplay can throw before a user gesture; callers fall back to AudioContext.destination.
  }
}

export function unlockIosPlaybackElement(): HTMLAudioElement | null {
  if (!shouldUseHtmlAudioPlayback()) return iosPlaybackEl;
  const audio = ensureIosPlaybackElement();
  if (!audio) return null;
  if (!audio.srcObject && !audio.src) audio.src = SILENT_WAV_DATA_URI;
  void playHtmlAudioSync(audio);
  return audio;
}

export function releaseIosPlaybackElement(): void {
  const audio = iosPlaybackEl;
  iosPlaybackEl = null;
  if (!audio) return;
  try {
    audio.pause();
  } catch {
    // ignore
  }
  try {
    audio.srcObject = null;
  } catch {
    // ignore
  }
  try {
    audio.removeAttribute("src");
    audio.load();
  } catch {
    // ignore
  }
  try {
    audio.remove();
  } catch {
    // ignore
  }
}

export function unlockDesktopAudio(): AudioContext {
  preferPlaybackAudioSession();
  if (!shared) shared = new AudioContext();
  playSilentUnlockBuffer(shared);
  if (audioContextNeedsResume(shared.state)) void shared.resume();
  unlockIosPlaybackElement();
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
  releaseIosPlaybackElement();
  if (!shared) return;
  const ctx = shared;
  shared = null;
  void ctx.close().catch(() => undefined);
}
