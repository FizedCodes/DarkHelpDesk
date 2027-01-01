import { MediaKind } from "./webrtc-transport.js";

export const AUDIO_WS_DROP_BYTES = 32 * 1024;
export const VIDEO_DELTA_DROP_BYTES = 256 * 1024;
export const VIDEO_KEYFRAME_RESUME_BYTES = 128 * 1024;
export const VIDEO_KEYFRAME_DROP_BYTES = 1024 * 1024;
export const KEYFRAME_REQUEST_THROTTLE_MS = 750;
export const VIEWER_REPLACED_CODE = 4009;
export const VIEWER_REPLACED_REASON = "replaced by another viewer";
export const VIEWER_REPLACED_MESSAGE = "Another viewer took over this session";

export interface ViewerSocketLike {
  OPEN?: number;
  readyState: number;
  send: (payload: string) => void;
  close: (code?: number, reason?: string) => void;
}

export interface ActiveViewerPair {
  videoWs: ViewerSocketLike;
  audioWs: ViewerSocketLike | null;
}

export interface VideoBackpressureState {
  awaitingKeyframeAfterDrop: boolean;
  lastKeyframeRequestAt: number;
}

export function isAudioMediaKind(kind: number): boolean {
  return kind === MediaKind.audio || kind === MediaKind.audioADPCM || kind === MediaKind.micAudio || kind === MediaKind.micADPCM;
}

export function isVideoMediaKind(kind: number): boolean {
  return (
    kind === MediaKind.jpeg ||
    kind === MediaKind.video ||
    kind === MediaKind.videoH264 ||
    kind === MediaKind.jpegMonitor ||
    kind === MediaKind.videoH264Monitor
  );
}

export function monitorPacketIndex(kind: number, payload: Uint8Array): number {
  if (kind === MediaKind.videoH264Monitor || kind === MediaKind.jpegMonitor) {
    return payload[0] ?? 0;
  }
  return 0;
}

export function unwrapMonitorPayload(kind: number, payload: Uint8Array): Uint8Array {
  if (kind === MediaKind.videoH264Monitor || kind === MediaKind.jpegMonitor) {
    return payload.subarray(1);
  }
  return payload;
}

export function isH264Keyframe(kind: number, payload: Uint8Array): boolean {
  if (kind === MediaKind.videoH264) return (payload[0] ?? 0) === 1;
  if (kind === MediaKind.videoH264Monitor) return (payload[1] ?? 0) === 1;
  return false;
}

export function isJpegMediaKind(kind: number): boolean {
  return kind === MediaKind.jpeg || kind === MediaKind.jpegMonitor || kind === MediaKind.video;
}

export function decideAudioRoute(options: {
  audioWsOpen: boolean;
  audioBufferedAmount: number;
  viewerHidden?: boolean;
  hiddenTab?: boolean;
}): { target: "audio" | "video"; drop: boolean } {
  if (options.hiddenTab && options.viewerHidden) {
    return { target: options.audioWsOpen ? "audio" : "video", drop: false };
  }
  if (!options.audioWsOpen) return { target: "video", drop: false };
  if (options.audioBufferedAmount > AUDIO_WS_DROP_BYTES) return { target: "audio", drop: true };
  return { target: "audio", drop: false };
}

export function decideHiddenVideoDrop(options: {
  hiddenTab: boolean;
  viewerHidden: boolean;
  kindIsVideo: boolean;
}): boolean {
  return options.hiddenTab && options.viewerHidden && options.kindIsVideo;
}

export function decideVideoSend(options: {
  kind: number;
  payload: Uint8Array;
  bufferedAmount: number;
  state: VideoBackpressureState;
  now: number;
}): { drop: boolean; requestKeyframe: boolean; state: VideoBackpressureState } {
  const keyframe = isH264Keyframe(options.kind, options.payload);
  let awaiting = options.state.awaitingKeyframeAfterDrop;
  let drop = false;

  if (keyframe) {
    if (options.bufferedAmount > VIDEO_KEYFRAME_DROP_BYTES) {
      drop = true;
      awaiting = true;
    }
  } else if (awaiting || options.bufferedAmount > VIDEO_DELTA_DROP_BYTES) {
    drop = true;
    awaiting = true;
  }

  let requestKeyframe = false;
  let lastKeyframeRequestAt = options.state.lastKeyframeRequestAt;
  if (awaiting && options.bufferedAmount < VIDEO_KEYFRAME_RESUME_BYTES && options.now - lastKeyframeRequestAt >= KEYFRAME_REQUEST_THROTTLE_MS) {
    requestKeyframe = true;
    lastKeyframeRequestAt = options.now;
  }

  if (keyframe && !drop) awaiting = false;

  return {
    drop,
    requestKeyframe,
    state: { awaitingKeyframeAfterDrop: awaiting, lastKeyframeRequestAt },
  };
}

export function closeViewerSocket(socket: ViewerSocketLike | null | undefined, code: number, reason: string, notifyReplaced = false): void {
  if (!socket) return;
  const open = socket.OPEN ?? 1;
  if (socket.readyState !== open) return;
  if (notifyReplaced) {
    socket.send(JSON.stringify({ type: "replaced", reason: VIEWER_REPLACED_MESSAGE }));
  }
  socket.close(code, reason);
}

export function replaceViewerPair(
  previous: ActiveViewerPair | undefined,
  nextVideo: ViewerSocketLike,
): ActiveViewerPair {
  if (previous && previous.videoWs !== nextVideo) {
    closeViewerSocket(previous.videoWs, VIEWER_REPLACED_CODE, VIEWER_REPLACED_REASON, true);
    closeViewerSocket(previous.audioWs, VIEWER_REPLACED_CODE, VIEWER_REPLACED_REASON, true);
  }
  return { videoWs: nextVideo, audioWs: previous?.videoWs === nextVideo ? previous.audioWs : null };
}

export function enableTcpNoDelay(socket: unknown): void {
  const candidate = socket as {
    setNoDelay?: (noDelay?: boolean) => void;
    _socket?: { setNoDelay?: (noDelay?: boolean) => void };
    _sock?: { setNoDelay?: (noDelay?: boolean) => void };
  } | null;
  if (!candidate) return;
  if (typeof candidate.setNoDelay === "function") {
    candidate.setNoDelay(true);
    return;
  }
  if (typeof candidate._socket?.setNoDelay === "function") {
    candidate._socket.setNoDelay(true);
    return;
  }
  if (typeof candidate._sock?.setNoDelay === "function") {
    candidate._sock.setNoDelay(true);
  }
}
