export const HIDDEN_VIDEO_QUEUE_MAX = 2;
export const HIDDEN_RESUME_LIVE_MS = 1000;
export const RESUME_LIVENESS_GRACE_MS = 2500;
export const JS_FREEZE_GAP_MS = 1500;
export const HIDDEN_AUDIO_DROP_BYTES = 8 * 1024;
export const RESUME_COALESCE_MS = 300;
export const CATCHING_UP_CEILING_MS = 5000;
export const CATCHING_UP_CYCLE_MS = 3000;
export const PENDING_KEYFRAME_RETRY_MS = 1000;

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
  return false;
}

export function blurKeepsViewerLive(signals: ViewerPresenceSignals): boolean {
  return signals.visibilityState !== "hidden" && !signals.frozen && !viewerIsBackgrounded(signals);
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
  return { resync, dropBacklog: resync, dropAudio: false, requestKeyframe: resync };
}

export function shouldPauseAudio(options: { hidden: boolean; hiddenTabEnabled: boolean }): boolean {
  if (options.hiddenTabEnabled) return false;
  return options.hidden;
}

export function shouldDropHiddenAudio(options: { hiddenTab: boolean; viewerHidden: boolean }): boolean {
  if (options.hiddenTab) return false;
  return options.viewerHidden;
}

export function shouldDropUntilLiveKeyframe(options: {
  awaitingLiveKeyframe: boolean;
  keyframe: boolean;
}): boolean {
  return options.awaitingLiveKeyframe && !options.keyframe;
}

export function shouldCountReceivedFrame(options: {
  hiddenTabEnabled: boolean;
  waitingForKeyframe: boolean;
  configuring: boolean;
  awaitingLiveKeyframe: boolean;
  keyframe: boolean;
}): boolean {
  if (!options.hiddenTabEnabled) return true;
  if (options.awaitingLiveKeyframe && !options.keyframe) return false;
  if (options.configuring && !options.keyframe) return false;
  if (options.waitingForKeyframe && !options.keyframe) return false;
  return true;
}

export function shouldSuppressLagResync(options: {
  hiddenTabEnabled: boolean;
  now: number;
  resumeGraceUntil: number;
  awaitingLiveKeyframe: boolean;
  waitingForKeyframe: boolean;
}): boolean {
  if (!options.hiddenTabEnabled) return false;
  if (options.now < options.resumeGraceUntil) return true;
  return options.awaitingLiveKeyframe || options.waitingForKeyframe;
}

export function shouldRetryPendingKeyframe(options: {
  now: number;
  lastRequestAt: number;
  retryMs?: number;
}): boolean {
  const retryMs = options.retryMs ?? PENDING_KEYFRAME_RETRY_MS;
  if (options.lastRequestAt <= 0) return true;
  return options.now - options.lastRequestAt >= retryMs;
}

export function shouldClearCatchingUp(options: {
  hiddenTabEnabled: boolean;
  liveKeyframeDecoded: boolean;
  decodeQueueSize: number;
  threshold: number;
  gap: number;
}): boolean {
  if (!options.hiddenTabEnabled) return options.gap === 0 && options.decodeQueueSize === 0;
  return options.liveKeyframeDecoded && options.decodeQueueSize < options.threshold;
}

export interface ResumeCoalesceState {
  pending: boolean;
  lastResumeAt: number;
  epoch: number;
  resyncs: number;
}

export function emptyResumeCoalesce(): ResumeCoalesceState {
  return { pending: false, lastResumeAt: 0, epoch: 0, resyncs: 0 };
}

export function noteResumeBackground(state: ResumeCoalesceState): ResumeCoalesceState {
  return { ...state, pending: true };
}

export function coalesceViewerResume(
  state: ResumeCoalesceState,
  now: number,
  coalesceMs = RESUME_COALESCE_MS,
): { state: ResumeCoalesceState; resume: boolean } {
  if (!state.pending) return { state, resume: false };
  if (state.lastResumeAt > 0 && now - state.lastResumeAt < coalesceMs) {
    return { state: { ...state, pending: false }, resume: false };
  }
  return {
    state: {
      pending: false,
      lastResumeAt: now,
      epoch: state.epoch + 1,
      resyncs: state.resyncs + 1,
    },
    resume: true,
  };
}

export function catchingUpCeilingDecision(options: {
  hiddenTabEnabled: boolean;
  catchingUp: boolean;
  now: number;
  catchingUpSince: number;
  lastForcedAt: number;
  ceilingMs?: number;
  cycleMs?: number;
}): { force: boolean; catchingUpSince: number } {
  if (!options.hiddenTabEnabled || !options.catchingUp) {
    return { force: false, catchingUpSince: 0 };
  }
  const since = options.catchingUpSince > 0 ? options.catchingUpSince : options.now;
  const ceilingMs = options.ceilingMs ?? CATCHING_UP_CEILING_MS;
  const cycleMs = options.cycleMs ?? CATCHING_UP_CYCLE_MS;
  if (options.now - since < ceilingMs) return { force: false, catchingUpSince: since };
  if (options.lastForcedAt > 0 && options.now - options.lastForcedAt < cycleMs) {
    return { force: false, catchingUpSince: since };
  }
  return { force: true, catchingUpSince: since };
}

export function simulateResumeBurst(events: Array<{ type: "blur" | "visible" | "focus" | "pause" | "unpause"; at: number }>): {
  resyncs: number;
  epoch: number;
} {
  let state = emptyResumeCoalesce();
  for (const event of events) {
    if (event.type === "pause") {
      state = noteResumeBackground(state);
      continue;
    }
    if (event.type === "blur" || event.type === "focus") {
      continue;
    }
    state = coalesceViewerResume(state, event.at).state;
  }
  return { resyncs: state.resyncs, epoch: state.epoch };
}

export function simulatePreKeyGap(options: {
  hiddenTabEnabled: boolean;
  deltas: number;
  waitingForKeyframe?: boolean;
  configuring?: boolean;
  awaitingLiveKeyframe?: boolean;
}): { received: number; decoded: number; droppedPreKey: number; gap: number } {
  let received = 0;
  let droppedPreKey = 0;
  for (let i = 0; i < options.deltas; i += 1) {
    if (
      shouldCountReceivedFrame({
        hiddenTabEnabled: options.hiddenTabEnabled,
        waitingForKeyframe: options.waitingForKeyframe ?? true,
        configuring: options.configuring ?? false,
        awaitingLiveKeyframe: options.awaitingLiveKeyframe ?? false,
        keyframe: false,
      })
    ) {
      received += 1;
    } else {
      droppedPreKey += 1;
    }
  }
  return { received, decoded: 0, droppedPreKey, gap: Math.max(0, received) };
}

export function simulateGraceLag(options: {
  hiddenTabEnabled: boolean;
  now: number;
  resumeGraceUntil: number;
  gap: number;
  fps?: number;
}): { catchingUp: boolean; resync: boolean } {
  const suppressed = shouldSuppressLagResync({
    hiddenTabEnabled: options.hiddenTabEnabled,
    now: options.now,
    resumeGraceUntil: options.resumeGraceUntil,
    awaitingLiveKeyframe: false,
    waitingForKeyframe: false,
  });
  if (suppressed) return { catchingUp: false, resync: false };
  const lagging = options.gap >= 5;
  return { catchingUp: lagging, resync: lagging };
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
  return shouldDropHiddenAudio(options);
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
  if (options.mode === "blur") {
    return {
      disconnected: false,
      reconnects: 0,
      droppedVideoBacklog: false,
      droppedAudioBacklog: false,
      requestedKeyframe: false,
      liveWithinMs: 0,
      replayedBacklog: false,
      catchingUp: false,
      live: true,
      mode: options.mode,
      durationMs: options.durationMs,
    };
  }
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
    droppedAudioBacklog: false,
    requestedKeyframe: resume.requestKeyframe && hiddenTabEnabled,
    liveWithinMs,
    replayedBacklog: hiddenTabEnabled ? false : replayedBacklog,
    catchingUp,
    live: hiddenTabEnabled ? true : live,
    mode: options.mode,
    durationMs: options.durationMs,
  };
}
