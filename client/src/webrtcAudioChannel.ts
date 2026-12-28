export const AUDIO_WS_RETRY_MS = 1500;

export function webrtcViewerSocketUrl(options: {
  protocol: string;
  host: string;
  sessionId: string;
  audio?: boolean;
}): string {
  const audio = options.audio ? "&channel=audio" : "";
  return `${options.protocol}://${options.host}/ws/webrtc?sessionId=${encodeURIComponent(options.sessionId)}${audio}`;
}

export function shouldRetryAudioSocket(options: {
  sessionClosed: boolean;
  videoOpen: boolean;
  replaced: boolean;
  retriesUsed: number;
}): boolean {
  if (options.sessionClosed || options.replaced || !options.videoOpen) return false;
  return options.retriesUsed < 1;
}
