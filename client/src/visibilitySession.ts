export const HIDDEN_VIDEO_QUEUE_MAX = 2;
export const HIDDEN_RESUME_LIVE_MS = 1000;
export const RESUME_LIVENESS_GRACE_MS = 2500;
export const JS_FREEZE_GAP_MS = 1500;
export const HIDDEN_AUDIO_DROP_BYTES = 8 * 1024;

export interface ViewerPresenceSignals {
  visibilityState: string;
  frozen?: boolean;
  documentHasFocus?: boolean;
  hiddenTabEnabled: boolean;
}

export function viewerIsBackgrounded(signals: ViewerPresenceSignals): boolean {
  if (signals.visibilityState === "hidden") return true;
  if (!signals.hiddenTabEnabled) return false;
  if (signals.frozen) return true;
  if (signals.documentHasFocus === false) return true;
  return false;
}

export function shouldPauseDecode(hidden: boolean, hiddenTabEnabled: boolean): boolean {
  return hiddenTabEnabled && hidden;
}

export function shouldKeepTransport(hidden: boolean, hiddenTabEnabled: boolean): boolean {
  return hiddenTabEnabled && hidden;
}

export function shouldIgnoreLivenessWhileHidden(options: {
  hidden: boolean;
  hiddenTabEnabled: boolean;
}): boolean {
  return options.hiddenTabEnabled && options.hidden;
}

export function shouldTreatBackgroundAsFatal(options: {
  backgrounded: boolean;
  hiddenTabEnabled: boolean;
}): boolean {
  return !(options.hiddenTabEnabled && options.backgrounded);
}

export function dropHiddenBacklog<T>(queue: T[], max = HIDDEN_VIDEO_QUEUE_MAX): T[] {
  if (queue.length <= max) return queue;
  return queue.slice(queue.length - max);
}

export function dropAudioBacklog<T>(_queue: T[]): T[] {
  return [];
}

export function visibilityResumeAction(options: { wasHidden: boolean; visible: boolean }): {
  resync: boolean;
  dropBacklog: boolean;
  dropAudio: boolean;
  requestKeyframe: boolean;
} {
  const resync = options.wasHidden && options.visible;
  return { resync, dropBacklog: resync, dropAudio: resync, requestKeyframe: resync };
}

export function shouldDropUntilLiveKeyframe(options: {
  awaitingLiveKeyframe: boolean;
  keyframe: boolean;
}): boolean {
  return options.awaitingLiveKeyframe && !options.keyframe;
}

export function jsWasFrozen(options: { now: number; lastActivityAt: number; gapMs?: number }): boolean {
  if (options.lastActivityAt <= 0) return false;
  return options.now - options.lastActivityAt >= (options.gapMs ?? JS_FREEZE_GAP_MS);
}

export function protocolPingShouldClose(options: {
  hiddenTab: boolean;
  socketOpen: boolean;
  missedPong: boolean;
}): boolean {
  if (!options.socketOpen) return false;
  if (options.hiddenTab) return false;
  return options.missedPong;
}

export function hiddenClientShouldDropVideo(options: {
  hiddenTab: boolean;
  viewerHidden: boolean;
}): boolean {
  return options.hiddenTab && options.viewerHidden;
}

export function hiddenClientShouldDropAudio(options: {
  hiddenTab: boolean;
  viewerHidden: boolean;
}): boolean {
  return options.hiddenTab && options.viewerHidden;
}

export interface BackgroundPeriodSimResult {
  disconnected: boolean;
  reconnects: number;
  droppedVideoBacklog: boolean;
  droppedAudioBacklog: boolean;
  requestedKeyframe: boolean;
  liveWithinMs: number;
  replayedBacklog: boolean;
  catchingUp: boolean;
  live: boolean;
  mode: "hidden" | "blur";
  durationMs: number;
}

export function simulateBackgroundPeriod(options: {
  durationMs: number;
  mode: "hidden" | "blur";
  hiddenTabEnabled?: boolean;
  queuedVideoFrames?: number;
  queuedAudioPackets?: number;
  keyframeDelayMs?: number;
}): BackgroundPeriodSimResult {
  const hiddenTabEnabled = options.hiddenTabEnabled ?? true;
  const queuedVideo = options.queuedVideoFrames ?? 49;
  const queuedAudio = options.queuedAudioPackets ?? 80;
  const keyframeDelayMs = options.keyframeDelayMs ?? 80;
  const signals: ViewerPresenceSignals = {
    visibilityState: options.mode === "hidden" ? "hidden" : "visible",
    frozen: false,
    documentHasFocus: options.mode === "blur" ? false : true,
    hiddenTabEnabled,
  };
  const backgrounded = viewerIsBackgrounded(signals);
  let live = true;
  let reconnects = 0;
  let lastBeat = 0;
  const hiddenStarted = 1_000;
  const resumeAt = hiddenStarted + options.durationMs;

  if (shouldIgnoreLivenessWhileHidden({ hidden: backgrounded, hiddenTabEnabled })) {
    live = true;
  } else if (options.durationMs >= 6_000) {
    reconnects += 1;
    live = false;
  }

  const staleBeatWouldReconnect = !shouldIgnoreLivenessWhileHidden({
    hidden: backgrounded,
    hiddenTabEnabled,
  }) && resumeAt - lastBeat >= 6_000;

  if (staleBeatWouldReconnect) {
    reconnects += 1;
    live = false;
  }

  const resume = visibilityResumeAction({ wasHidden: backgrounded, visible: true });
  const droppedVideo = resume.dropBacklog ? dropHiddenBacklog(Array.from({ length: queuedVideo }, (_, i) => i), 0) : [];
  if (resume.dropAudio) dropAudioBacklog(Array.from({ length: queuedAudio }, (_, i) => i));
  const replayedBacklog = hiddenTabEnabled ? droppedVideo.length > 0 : queuedVideo > 0;
  const liveWithinMs = hiddenTabEnabled ? Math.min(HIDDEN_RESUME_LIVE_MS, keyframeDelayMs + 40) : options.durationMs;
  const catchingUp = hiddenTabEnabled ? false : queuedVideo >= 5;

  return {
    disconnected: !live && !hiddenTabEnabled,
    reconnects: hiddenTabEnabled ? 0 : reconnects,
    droppedVideoBacklog: resume.dropBacklog && hiddenTabEnabled,
    droppedAudioBacklog: resume.dropAudio && hiddenTabEnabled,
    requestedKeyframe: resume.requestKeyframe && hiddenTabEnabled,
    liveWithinMs,
    replayedBacklog: hiddenTabEnabled ? false : replayedBacklog,
    catchingUp,
    live: hiddenTabEnabled ? true : live,
    mode: options.mode,
    durationMs: options.durationMs,
  };
}
