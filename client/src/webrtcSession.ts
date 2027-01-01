import {
  ChunkAssembler,
  FIRST_FRAME_KEYFRAME_MS,
  MediaKind,
  VIEWER_TIMEOUT_MS,
  WS_FALLBACK_MS,
  shouldFallbackToWebSocket,
  viewerConnectTimedOut,
} from "./webrtcTransport";
import {
  DECODE_STALL_MS,
  KEYFRAME_DEBOUNCE_MS,
  KEYFRAME_WAIT_DEBOUNCE_MS,
  STATS_INTERVAL_MS,
  decodeCatchingUp,
  decodeLagDecision,
  decodeStallDecision,
  rebaselineDecodeCounters,
  shouldReconnectForLiveness,
  shouldRequestKeyframe,
  shouldResyncOnVisible,
  shouldSkipVideoDraw,
  statsSnapshot,
  decodeLagFrameThreshold,
  type MonitorDecodeState,
} from "./webrtcLiveness";
import { audioContextNeedsResume, desktopAudioContext, unlockDesktopAudio } from "./desktopAudio";
import { createRoomListen, type ListenMode, type RoomListenChain } from "./roomListen";
import { createWheelScaler, isMacViewer, mapViewerKeyEvent } from "./desktopInput";
import {
  classifyWebrtcJson,
  createClickToTrack,
  createViewOnlyGate,
  isTypingTarget,
  mapPointerToDesktop,
  mixerWarningText,
  type DesktopMonitorRect,
} from "./desktopUi";
import { isViewerReplaced, VIEWER_REPLACED_CODE } from "./webrtcReconnect";
import { featureFlags, resolveViewerFeatureFlags, setFeatureFlags } from "./featureFlags";
import { shouldBlockRemoteKeyboard } from "./floatConsole";
import {
  RESUME_LIVENESS_GRACE_MS,
  catchingUpCeilingDecision,
  coalesceViewerResume,
  emptyResumeCoalesce,
  jsWasFrozen,
  noteResumeBackground,
  shouldClearCatchingUp,
  shouldCountReceivedFrame,
  shouldDropUntilLiveKeyframe,
  shouldPauseDecode,
  shouldRetryPendingKeyframe,
  shouldSuppressLagResync,
  shouldPauseAudio,
  viewerIsBackgrounded,
  visibilityResumeAction,
  type ResumeCoalesceState,
} from "./visibilitySession";
import { startViewerHeartbeat, type HeartbeatClock } from "./viewerHeartbeat";
import { createPipVideoTrack, pipVideoSupport, requestViewerPip } from "./pipVideo";
import { readViewerAudioCounters } from "./webrtcAudio";
import { formatAudioDiag, readRtcAudioStats, type ViewerAudioDiag } from "./audioDiag";
import { AUDIO_WS_RETRY_MS, shouldRetryAudioSocket, webrtcViewerSocketUrl } from "./webrtcAudioChannel";
import {
  ICE_GRACE_MS,
  clientLocalGain,
  connectGainThroughHtmlAudio,
  createBufferSourcePlayer,
  createDesktopAudioPlayer,
  iceStateFailed,
  iceStateNeedsGrace,
  decodeAdpcmFrame,
  noteDesktopAudioPacket,
  noteViewerAudioRtt,
  parsePcm16Frame,
  resetDesktopAudioDiagnostics,
  setDesktopAudioContextState,
  setDesktopAudioPlayerMode,
  shouldPreferBufferAudioPlayer,
  type HtmlAudioRoute,
  type PcmPlayer,
} from "./webrtcAudio";
import {
  annexBHasIdrSpsPps,
  avcDecoderDescription,
  avcDescriptionKey,
  canUseWebCodecs,
  codecFromSps,
  h264ChunkData,
  h264DecodeFailureCount,
  h264DecodePlan,
  mediaDecodeTarget,
  nextH264DecodeFailure,
  parseH264Frame,
  selectH264DecoderConfig,
  shouldReuseH264Decoder,
  unwrapMonitorMedia,
  type H264DecoderMode,
  type H264Frame,
  type SelectedH264DecoderConfig,
} from "./webrtcVideo";

export interface WebrtcViewerHandle {
  close: () => void;
  send: (payload: unknown) => void;
  setMaster: (volume: number, muted: boolean) => void;
  setViewOnly: (viewOnly: boolean) => void;
  setInputContext: (next: { monitors?: DesktopMonitorRect[]; monitor?: string; layout?: "native" | "side" }) => void;
  setClickToTrack: (enabled: boolean) => void;
  setLocalMuted: (muted: boolean) => void;
  setRoomBoost: (enabled: boolean) => void;
  setListenMode: (mode: "voice" | "room") => void;
  setSeparateMic: (enabled: boolean) => void;
  setDecodePaused: (paused: boolean) => void;
  setNetworkRtt: (rttMs: number) => void;
  suppressZoomModifierKeys: (keys: string[], holdMs?: number) => void;
  requestPictureInPicture: () => Promise<boolean>;
}

export async function attachWebrtcViewer(options: {
  sessionId: string;
  canvas: HTMLCanvasElement;
  video?: HTMLVideoElement | null;
  stage?: HTMLElement | null;
  viewOnly: boolean;
  monitors?: DesktopMonitorRect[];
  layout?: "native" | "side";
  onLive: () => void;
  onControlOpen?: () => void;
  onDisconnect: () => void;
  onMixer: (payload: unknown) => void;
  onMixerError?: (message: string) => void;
  onStatus?: (payload: { type?: string; locked?: boolean; captureWarning?: string; monitors?: DesktopMonitorRect[]; activeMonitor?: number; fpsCap?: Record<string, number>; idle?: Record<string, boolean> }) => void;
  onError: (message: string) => void;
  onTransport?: (mode: "webrtc" | "ws") => void;
  onStats?: (stats: {
    fps: number;
    mbps: number;
    codec: string;
    fpsByMonitor?: Record<number, number>;
    received?: number;
    decoded?: number;
    decodeErrors?: number;
    gap?: number;
    lagMs?: number;
    decodeQueueSize?: number;
    catchingUp?: boolean;
    encodePath?: string;
    capturePath?: string;
    streamerVersion?: string;
    streamerHash?: string;
    monitorPaths?: Record<string, string>;
    activeMonitor?: number | null;
    fpsCap?: Record<string, number>;
    idle?: Record<string, boolean>;
    monitorStats?: Record<string, { fps?: number; bitrateKbps?: number; targetKbps?: number; idle?: boolean; encoder?: string; convertPath?: string; fallbackReason?: string; adapterVendor?: number }>;
    slowBy?: string;
    targetKbps?: number;
    bitrateScale?: number;
    abrState?: string;
    audioUnderruns?: number;
    audioConcealed?: number;
    audioBufferMs?: number;
    audioDiag?: string;
    viewerDecodeMs?: number;
    viewerDropped?: number;
    rttMs?: number;
  }) => void;
  onStall?: () => void;
  onFrame?: () => void;
  onSessionGone?: () => void;
  onReplaced?: () => void;
  clickToTrack?: boolean;
  onCodec?: (codec: string, reason?: string) => void;
  quality?: number;
  fps?: number;
  monitor?: string;
  master?: number;
  muted?: boolean;
}): Promise<WebrtcViewerHandle> {
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(webrtcViewerSocketUrl({ protocol: proto, host: window.location.host, sessionId: options.sessionId }));
  socket.binaryType = "arraybuffer";
  const audioAssembler = new ChunkAssembler();
  let audioSocket: WebSocket | null = null;
  let audioRetries = 0;
  let audioRetryTimer: number | null = null;
  const pc = new RTCPeerConnection();
  const channel = pc.createDataChannel("desktop");
  channel.binaryType = "arraybuffer";
  const assembler = new ChunkAssembler();
  let audioCtx: AudioContext | null = desktopAudioContext();
  let gain: GainNode | null = null;
  let roomListen: RoomListenChain | null = null;
  let listenMode: ListenMode = "voice";
  let htmlAudioRoute: HtmlAudioRoute | null = null;
  let player: PcmPlayer | null = null;
  let micPlayer: PcmPlayer | null = null;
  let splitMic = false;
  let desktopGain: GainNode | null = null;
  let localMuted = false;
  let bytes = 0;
  let received = 0;
  let decoded = 0;
  let decodeErrors = 0;
  let statsAt = Date.now();
  let lastFps = 1;
  let catchingUp = false;
  const readBackgrounded = () =>
    viewerIsBackgrounded({
      visibilityState: typeof document !== "undefined" ? document.visibilityState : "visible",
      frozen: pageFrozen,
      hiddenTabEnabled: featureFlags().hiddenTab,
    });
  let pageFrozen = false;
  let pageHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
  let pipSink = featureFlags().pipVideo && pipVideoSupport({ pipVideoEnabled: featureFlags().pipVideo }).supported
    ? createPipVideoTrack()
    : null;
  if (pipSink && options.video) {
    options.video.srcObject = new MediaStream([pipSink.track]);
    options.video.muted = true;
    options.video.playsInline = true;
    void options.video.play().catch(() => undefined);
  }
  let decodePaused = false;
  let wasHidden = pageHidden;
  let awaitingLiveKeyframe = false;
  let resumeGraceUntil = 0;
  let lastActivityAt = Date.now();
  let pendingResumeStall = false;
  let droppedPreKey = 0;
  let liveKeyframeDecoded = false;
  let catchingUpSince = 0;
  let lastForcedCatchUpAt = 0;
  let pendingGapBaseline = false;
  let resumeCoalesce: ResumeCoalesceState = emptyResumeCoalesce();
  const decodedByMonitor: Record<number, number> = {};
  const receivedByMonitor: Record<number, number> = {};
  const decodedTotalByMonitor: Record<number, number> = {};
  const lagSinceByMonitor: Record<number, number> = {};
  const monitorDecode = new Map<number, MonitorDecodeState>();
  const lastKeyframeAt = new Map<number, number>();
  let live = false;
  let closed = false;
  let transport: "webrtc" | "ws" = "webrtc";
  let codec = "JPEG";
  let encodePath = "";
  let capturePath = "";
  let streamerVersion = "";
  let streamerHash = "";
  let monitorPaths: Record<string, string> = {};
  let hostActiveMonitor: number | null = null;
  let fpsCap: Record<string, number> = {};
  let idleMonitors: Record<string, boolean> = {};
  let monitorStats: Record<string, { fps?: number; bitrateKbps?: number; targetKbps?: number; idle?: boolean; encoder?: string; convertPath?: string; fallbackReason?: string }> = {};
  let targetKbps = 0;
  let bitrateScale = 1;
  let abrState = "";
  let slowBy = "";
  let audioUnderruns = 0;
  let audioConcealed = 0;
  let audioBufferMs = 0;
  let viewerDecodeMs = 0;
  let viewerDropped = 0;
  const hiddenLatest = new Map<number, { payload: Uint8Array; jpeg: boolean }>();
  let decoderFailed = !canUseWebCodecs();
  let decodeFailures = 0;
  const configCache = new Map<string, SelectedH264DecoderConfig | null>();
  let streamMonitors: DesktopMonitorRect[] = options.monitors ?? [];
  let monitors = options.monitors ?? [];
  let activeMonitor = options.monitor ?? "all";
  let layout = options.layout ?? "native";
  type MonitorDecoderState = {
    decoder: VideoDecoder | null;
    decoderReady: boolean;
    configuredCodec: string;
    configuredDescriptionKey: string;
    decoderMode: H264DecoderMode;
    waitingForKeyframe: boolean;
    configuring: boolean;
    configureGeneration: number;
    pendingFrame: H264Frame | null;
  };
  const monitorDecoders = new Map<number, MonitorDecoderState>();
  const decoderState = (monitorIndex: number): MonitorDecoderState => {
    const existing = monitorDecoders.get(monitorIndex);
    if (existing) return existing;
    const created: MonitorDecoderState = {
      decoder: null,
      decoderReady: false,
      configuredCodec: "",
      configuredDescriptionKey: "",
      decoderMode: "annexb",
      waitingForKeyframe: true,
      configuring: false,
      configureGeneration: 0,
      pendingFrame: null,
    };
    monitorDecoders.set(monitorIndex, created);
    return created;
  };
  const startedAt = Date.now();
  let lastBeat = Date.now();
  let pingSentAt = 0;
  let viewerRttMs = 0;
  let networkRttMs = 0;
  let audioReportAt = 0;
  let audioDiagAt = 0;
  let desktopAudioPackets = 0;
  let micAudioPackets = 0;
  let audioDiagText = "";
  let iceGraceTimer: number | null = null;
  const noteBeat = () => {
    lastBeat = Date.now();
  };
  const decodeState = (monitorIndex: number): MonitorDecodeState => {
    const existing = monitorDecode.get(monitorIndex);
    if (existing) return existing;
    const created: MonitorDecodeState = { lastReceivedAt: 0, lastDecodedAt: 0, keyframeAttempts: 0 };
    monitorDecode.set(monitorIndex, created);
    return created;
  };
  const noteReceived = (monitorIndex: number) => {
    const state = decodeState(monitorIndex);
    state.lastReceivedAt = Date.now();
    receivedByMonitor[monitorIndex] = (receivedByMonitor[monitorIndex] ?? 0) + 1;
  };
  const noteDecoded = (monitorIndex: number) => {
    const state = decodeState(monitorIndex);
    state.lastDecodedAt = Date.now();
    state.keyframeAttempts = 0;
    decodedByMonitor[monitorIndex] = (decodedByMonitor[monitorIndex] ?? 0) + 1;
    decodedTotalByMonitor[monitorIndex] = (decodedTotalByMonitor[monitorIndex] ?? 0) + 1;
  };
  const currentDecodeQueueSize = () => {
    let queue = 0;
    for (const state of monitorDecoders.values()) {
      queue += state.decoder?.decodeQueueSize ?? 0;
    }
    return queue;
  };
  const rebaselineMonitor = (monitorIndex: number) => {
    const next = rebaselineDecodeCounters(receivedByMonitor[monitorIndex] ?? 0, decodedTotalByMonitor[monitorIndex] ?? 0);
    receivedByMonitor[monitorIndex] = next.received;
    decodedTotalByMonitor[monitorIndex] = next.decoded;
    lagSinceByMonitor[monitorIndex] = 0;
  };
  const rebaselineAll = () => {
    const next = rebaselineDecodeCounters(received, decoded);
    received = next.received;
    decoded = next.decoded;
    const indexes = new Set([...Object.keys(receivedByMonitor), ...Object.keys(decodedTotalByMonitor)].map(Number));
    if (indexes.size === 0) indexes.add(0);
    for (const index of indexes) rebaselineMonitor(index);
  };
  const noteVideo = (monitorIndex = 0) => {
    noteDecoded(monitorIndex);
    options.onFrame?.();
    if (!live) markLive(transport);
  };
  const requestKeyframe = (monitorIndex?: number, reason = "unspecified") => {
    const key = monitorIndex ?? -1;
    const now = Date.now();
    const debounceMs = reason === "wait-keyframe" || reason === "decode-stall" ? KEYFRAME_WAIT_DEBOUNCE_MS : KEYFRAME_DEBOUNCE_MS;
    if (reason === "wait-keyframe" && (decodeState(monitorIndex ?? 0).lastDecodedAt > 0) && Date.now() - decodeState(monitorIndex ?? 0).lastDecodedAt < KEYFRAME_WAIT_DEBOUNCE_MS) {
      return;
    }
    if (!shouldRequestKeyframe({ now, lastRequestAt: lastKeyframeAt.get(key) ?? 0, debounceMs })) {
      return;
    }
    lastKeyframeAt.set(key, now);
    if (monitorIndex == null) sendControl({ type: "keyframe", reason });
    else sendControl({ type: "keyframe", monitorIndex, reason });
  };
  const emitStats = (force = false) => {
    const now = Date.now();
    const elapsed = now - statsAt;
    if (!force && elapsed < STATS_INTERVAL_MS) return;
    const snapshot = statsSnapshot({
      decodedByMonitor,
      bytes,
      elapsedMs: Math.max(elapsed, 1),
      codec,
      received,
      decoded,
      decodeErrors,
      decodeQueueSize: currentDecodeQueueSize(),
      catchingUp,
      encodePath,
      capturePath,
      streamerVersion,
      streamerHash,
      monitorPaths,
      activeMonitor: hostActiveMonitor,
      fpsCap,
      idle: idleMonitors,
    });
    const viewerAudio = readViewerAudioCounters();
    if (featureFlags().monitorStats && Object.keys(monitorStats).length > 0) {
      const fpsByMonitor: Record<number, number> = { ...snapshot.fpsByMonitor };
      let total = 0;
      for (const [key, row] of Object.entries(monitorStats)) {
        if (typeof row.fps === "number" && row.fps > 0) {
          fpsByMonitor[Number(key)] = row.fps;
          total += row.fps;
        } else if (typeof row.fps === "number") {
          total += fpsByMonitor[Number(key)] ?? 0;
        }
      }
      snapshot.fpsByMonitor = fpsByMonitor;
      if (total > 0) snapshot.fps = total;
    }
    lastFps = snapshot.fps > 0 ? snapshot.fps : lastFps;
    const laggingNow = decodeCatchingUp({
      received,
      decoded,
      decodeQueueSize: snapshot.decodeQueueSize,
      lagMs: snapshot.lagMs,
      fps: lastFps,
    });
    if (laggingNow) catchingUp = true;
    else if (
      shouldClearCatchingUp({
        hiddenTabEnabled: featureFlags().hiddenTab,
        liveKeyframeDecoded,
        decodeQueueSize: snapshot.decodeQueueSize ?? 0,
        threshold: decodeLagFrameThreshold(lastFps),
        gap: snapshot.gap ?? 0,
      })
    ) {
      catchingUp = false;
    }
    options.onStats?.({
      ...snapshot,
      catchingUp,
      targetKbps,
      bitrateScale,
      abrState,
      monitorStats,
      slowBy,
      audioUnderruns: Math.max(audioUnderruns, viewerAudio.underruns),
      audioConcealed: Math.max(audioConcealed, viewerAudio.concealedGaps),
      audioBufferMs: viewerAudio.bufferDepthMs || audioBufferMs,
      audioDiag: audioDiagText,
      viewerDecodeMs,
      viewerDropped,
      rttMs: viewerRttMs,
    });
    bytes = 0;
    statsAt = now;
    for (const key of Object.keys(decodedByMonitor)) decodedByMonitor[Number(key)] = 0;
  };
  const resyncLiveVideo = (monitorIndex?: number, force = false) => {
    const key = monitorIndex ?? -1;
    const now = Date.now();
    if (!force && !shouldRequestKeyframe({ now, lastRequestAt: lastKeyframeAt.get(key) ?? 0, debounceMs: KEYFRAME_DEBOUNCE_MS })) {
      return;
    }
    catchingUp = !force;
    if (catchingUp && catchingUpSince === 0) catchingUpSince = now;
    liveKeyframeDecoded = false;
    resetDecoder(monitorIndex);
    lastKeyframeAt.set(key, 0);
    requestKeyframe(monitorIndex, force ? "resume" : "lag-resync");
    if (monitorIndex == null) rebaselineAll();
    else {
      rebaselineMonitor(monitorIndex);
      const next = rebaselineDecodeCounters(received, decoded);
      received = next.received;
      decoded = next.decoded;
    }
    emitStats(true);
  };
  const flushAudioBacklog = () => {
    player?.flush?.();
  };
  const enterBackground = () => {
    pageHidden = true;
    wasHidden = true;
    if (!featureFlags().hiddenTab) return;
    resumeCoalesce = noteResumeBackground(resumeCoalesce);
    hiddenLatest.clear();
    if (!featureFlags().hiddenTab) flushAudioBacklog();
    sendControl({ type: "viewer-state", hidden: true });
  };
  const resumeFromBackground = () => {
    const resume = visibilityResumeAction({ wasHidden: true, visible: true });
    const returning = wasHidden || pageHidden || resumeCoalesce.pending;
    pageHidden = false;
    wasHidden = false;
    pageFrozen = false;
    if (!featureFlags().hiddenTab) {
      if (resume.dropBacklog) hiddenLatest.clear();
      if (resume.resync) resyncLiveVideo();
      return;
    }
    if (returning) resumeCoalesce = noteResumeBackground(resumeCoalesce);
    const coalesced = coalesceViewerResume(resumeCoalesce, Date.now());
    resumeCoalesce = coalesced.state;
    if (!coalesced.resume) return;
    if (resume.dropBacklog) hiddenLatest.clear();
    if (resume.dropAudio && !featureFlags().hiddenTab) flushAudioBacklog();
    awaitingLiveKeyframe = true;
    catchingUp = false;
    catchingUpSince = 0;
    liveKeyframeDecoded = false;
    resumeGraceUntil = Date.now() + RESUME_LIVENESS_GRACE_MS;
    lastBeat = Date.now();
    sendControl({ type: "viewer-state", hidden: false });
    if (resume.resync || resume.requestKeyframe) resyncLiveVideo(undefined, true);
    if (pendingResumeStall) {
      pendingResumeStall = false;
      const socketOpen = socket.readyState === WebSocket.OPEN;
      const iceDead = iceStateFailed(pc.iceConnectionState) || pc.connectionState === "failed";
      if (!socketOpen || iceDead) options.onStall?.();
    }
  };
  const noteActivity = () => {
    const now = Date.now();
    const frozenGap = featureFlags().hiddenTab && jsWasFrozen({ now, lastActivityAt });
    lastActivityAt = now;
    if (!frozenGap || !live) return;
    if (readBackgrounded()) {
      enterBackground();
      return;
    }
    if (wasHidden || pageHidden || awaitingLiveKeyframe) resumeFromBackground();
    else {
      wasHidden = true;
      resumeFromBackground();
    }
  };
  const noteFatalOrStall = () => {
    if (featureFlags().hiddenTab && (pageHidden || readBackgrounded())) {
      pendingResumeStall = true;
      return;
    }
    options.onStall?.();
  };
  const maybeLagResync = (now: number) => {
    const indexes = monitorDecoders.size > 0 ? [...monitorDecoders.keys()] : [0];
    const waiting = indexes.some((monitorIndex) => decoderState(monitorIndex).waitingForKeyframe || decoderState(monitorIndex).configuring);
    if (
      shouldSuppressLagResync({
        hiddenTabEnabled: featureFlags().hiddenTab,
        now,
        resumeGraceUntil,
        awaitingLiveKeyframe,
        waitingForKeyframe: waiting,
      })
    ) {
      if (
        featureFlags().hiddenTab &&
        (awaitingLiveKeyframe || waiting) &&
        shouldRetryPendingKeyframe({ now, lastRequestAt: lastKeyframeAt.get(-1) ?? lastKeyframeAt.get(indexes[0] ?? 0) ?? 0 })
      ) {
        requestKeyframe(undefined, "pending-keyframe");
      }
      return;
    }
    for (const monitorIndex of indexes) {
      const decision = decodeLagDecision({
        now,
        received: receivedByMonitor[monitorIndex] ?? received,
        decoded: decodedTotalByMonitor[monitorIndex] ?? decoded,
        decodeQueueSize: decoderState(monitorIndex).decoder?.decodeQueueSize ?? 0,
        fps: lastFps,
        lagSince: lagSinceByMonitor[monitorIndex] ?? 0,
        lastResyncAt: lastKeyframeAt.get(monitorIndex) ?? lastKeyframeAt.get(-1) ?? 0,
      });
      lagSinceByMonitor[monitorIndex] = decision.lagSince;
      if (decision.lagging) {
        catchingUp = true;
        if (catchingUpSince === 0) catchingUpSince = now;
      }
      if (decision.resync) resyncLiveVideo(monitorIndex);
    }
    const ceiling = catchingUpCeilingDecision({
      hiddenTabEnabled: featureFlags().hiddenTab,
      catchingUp,
      now,
      catchingUpSince,
      lastForcedAt: lastForcedCatchUpAt,
    });
    catchingUpSince = ceiling.catchingUpSince;
    if (ceiling.force) {
      lastForcedCatchUpAt = now;
      resyncLiveVideo(undefined, true);
      catchingUp = false;
      catchingUpSince = 0;
    }
    if (!catchingUp) {
      catchingUp = decodeCatchingUp({
        received,
        decoded,
        decodeQueueSize: currentDecodeQueueSize(),
        fps: lastFps,
      });
    } else if (
      !decodeCatchingUp({
        received,
        decoded,
        decodeQueueSize: currentDecodeQueueSize(),
        fps: lastFps,
      })
    ) {
      catchingUp = false;
    }
  };
  const clearIceGrace = () => {
    if (iceGraceTimer == null) return;
    window.clearTimeout(iceGraceTimer);
    iceGraceTimer = null;
  };
  const scheduleIceGrace = () => {
    if (closed || iceGraceTimer != null) return;
    iceGraceTimer = window.setTimeout(() => {
      iceGraceTimer = null;
      if (closed || !live) return;
      if (iceStateNeedsGrace(pc.iceConnectionState) || iceStateFailed(pc.iceConnectionState) || pc.connectionState === "disconnected" || pc.connectionState === "failed") {
        noteFatalOrStall();
      }
    }, ICE_GRACE_MS);
  };

  const handleJson = (payload: { type?: string; codec?: string; reason?: string; error?: string; locked?: boolean; captureWarning?: string; monitors?: DesktopMonitorRect[]; encodePath?: string; capturePath?: string; streamerVersion?: string; streamerHash?: string; monitorPaths?: Record<string, string>; activeMonitor?: number; fpsCap?: Record<string, number>; idle?: Record<string, boolean>; monitorStats?: Record<string, { fps?: number; bitrateKbps?: number; targetKbps?: number; idle?: boolean; encoder?: string; convertPath?: string; fallbackReason?: string; adapterVendor?: number }>; slowBy?: string; targetKbps?: number; bitrateScale?: number; abrState?: string; featureFlags?: Record<string, boolean>; audioUnderruns?: number; audioConcealed?: number; audioBufferMs?: number }) => {
    noteActivity();
    const kind = classifyWebrtcJson(payload);
    if (payload.monitors && payload.monitors.length > 0) {
      streamMonitors = payload.monitors;
    }
    if (payload.streamerVersion) streamerVersion = payload.streamerVersion;
    if (payload.streamerHash) streamerHash = payload.streamerHash;
    if (payload.monitorPaths) monitorPaths = payload.monitorPaths;
    if (payload.encodePath) encodePath = payload.encodePath;
    if (payload.capturePath) capturePath = payload.capturePath;
    if (typeof payload.activeMonitor === "number") hostActiveMonitor = payload.activeMonitor;
    if (payload.fpsCap) fpsCap = payload.fpsCap;
    if (payload.idle) idleMonitors = payload.idle;
    if (payload.monitorStats) {
      monitorStats = payload.monitorStats;
      for (const [key, row] of Object.entries(payload.monitorStats)) {
        if (typeof row.idle === "boolean") idleMonitors[key] = row.idle;
      }
    }
    if (payload.slowBy) slowBy = payload.slowBy;
    if (typeof payload.targetKbps === "number") targetKbps = payload.targetKbps;
    if (typeof payload.bitrateScale === "number") bitrateScale = payload.bitrateScale;
    if (payload.abrState) abrState = payload.abrState;
    if (typeof payload.audioUnderruns === "number") audioUnderruns = payload.audioUnderruns;
    if (typeof payload.audioConcealed === "number") audioConcealed = payload.audioConcealed;
    if (typeof payload.audioBufferMs === "number") audioBufferMs = payload.audioBufferMs;
    if (payload.featureFlags) setFeatureFlags(resolveViewerFeatureFlags(payload.featureFlags as never));
    if (payload.type === "pong" && pingSentAt > 0) {
      viewerRttMs = Math.max(0, Date.now() - pingSentAt);
      noteViewerAudioRtt(viewerRttMs);
    }
    if (payload.type === "ready" || payload.type === "pong" || payload.type === "status" || payload.type === "active" || payload.locked != null || payload.captureWarning || typeof payload.activeMonitor === "number") {
      options.onStatus?.(payload);
    }
    if (kind === "mixer" || kind === "mixer-warning") {
      options.onMixer(payload);
      const warning = mixerWarningText(payload);
      if (warning) options.onMixerError?.(warning);
      return;
    }
    if (kind === "heartbeat" || kind === "codec") noteBeat();
    if (kind === "codec" && payload.codec) {
      if (payload.encodePath) encodePath = payload.encodePath;
      if (payload.capturePath) capturePath = payload.capturePath;
      options.onCodec?.(payload.codec, payload.reason);
    }
    if (kind === "fatal-error" && payload.error) options.onError(payload.error);
    if (kind === "replaced" || isViewerReplaced({ type: payload.type })) {
      if (closed) return;
      closed = true;
      closeAudioSocket();
      options.onReplaced?.();
      return;
    }
  };

  const markLive = (mode: "webrtc" | "ws") => {
    if (closed) return;
    transport = mode;
    options.onTransport?.(mode);
    if (!live) {
      live = true;
    }
    options.onLive();
  };

  const sendSignal = (payload: unknown) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
  };

  const sendControl = (payload: unknown) => {
    const text = JSON.stringify(payload);
    if (transport === "ws" || channel.readyState !== "open") {
      if (socket.readyState === WebSocket.OPEN) socket.send(text);
      return;
    }
    channel.send(text);
  };

  const enableWsFallback = () => {
    if (closed || channel.readyState === "open") return;
    transport = "ws";
    options.onTransport?.("ws");
    sendSignal({ type: "transport", mode: "ws" });
    requestKeyframe();
  };

  const noteFrame = (payloadBytes: number, nextCodec: string, monitorIndex = 0) => {
    codec = nextCodec;
    bytes += payloadBytes;
    noteReceived(monitorIndex);
    noteVideo(monitorIndex);
  };

  const applyLocalGain = () => {
    const now = audioCtx?.currentTime ?? 0;
    if (splitMic) {
      if (gain) gain.gain.setTargetAtTime(1, now, 0.015);
      if (desktopGain) desktopGain.gain.setTargetAtTime(clientLocalGain(localMuted), now, 0.015);
      return;
    }
    if (gain) gain.gain.setTargetAtTime(clientLocalGain(localMuted), now, 0.015);
  };

  const ensureAudio = () => {
    audioCtx = desktopAudioContext() ?? unlockDesktopAudio();
    if (audioContextNeedsResume(audioCtx.state)) void audioCtx.resume();
    setDesktopAudioContextState(audioCtx.state);
    if (!gain) {
      gain = audioCtx.createGain();
      gain.gain.value = clientLocalGain(localMuted);
      htmlAudioRoute = connectGainThroughHtmlAudio({
        ctx: audioCtx,
        gain,
        preferHtmlAudio: shouldPreferBufferAudioPlayer(),
      });
    }
    if (!desktopGain && gain) {
      desktopGain = audioCtx.createGain();
      desktopGain.gain.value = 1;
      desktopGain.connect(gain);
    }
    if (!roomListen && gain) {
      roomListen = createRoomListen(audioCtx, gain);
      roomListen.setMode(listenMode);
    }
    if (!player && roomListen && desktopGain) {
      player = createBufferSourcePlayer(audioCtx, roomListen.input);
      setDesktopAudioPlayerMode("Buffer");
      if (!shouldPreferBufferAudioPlayer()) {
        void createDesktopAudioPlayer(audioCtx, roomListen.input).then((next) => {
          if (closed) {
            next.close();
            return;
          }
          player?.close();
          player = next;
        });
      }
    }
    if (!micPlayer && roomListen) {
      micPlayer = createBufferSourcePlayer(audioCtx, roomListen.input);
    }
    return audioCtx;
  };

  const playPcm = (payload: Uint8Array, adpcm = false, mic = false) => {
    if (shouldPauseAudio({ hidden: pageHidden || readBackgrounded(), hiddenTabEnabled: featureFlags().hiddenTab })) return;
    if (!featureFlags().hiddenTab && awaitingLiveKeyframe) return;
    const packet = adpcm ? decodeAdpcmFrame(payload) : parsePcm16Frame(payload);
    if (!packet) return;
    if (mic) micAudioPackets += 1;
    else desktopAudioPackets += 1;
    if (!mic) noteDesktopAudioPacket(packet);
    ensureAudio();
    applyLocalGain();
    // Mixed path is the only send path. A leftover mic packet still plays so a
    // split streamer cannot arrive with no mic.
    if (mic) micPlayer?.play(packet);
    else player?.play(packet);
  };

  const canvasForMonitor = (monitorIndex: number): HTMLCanvasElement => {
    if (activeMonitor === "all") {
      const id = streamMonitors[monitorIndex]?.id;
      if (id) {
        const tile = options.stage?.querySelector(`canvas[data-monitor-id="${id}"]`);
        if (tile instanceof HTMLCanvasElement) return tile;
      }
    }
    return options.canvas;
  };

  const drawVideoFrame = (monitorIndex: number, frame: VideoFrame) => {
    decodeFailures = h264DecodeFailureCount(decodeFailures, "decoded");
    decoded += 1;
    if (pendingGapBaseline) {
      pendingGapBaseline = false;
      liveKeyframeDecoded = true;
      if (featureFlags().hiddenTab) {
        const next = rebaselineDecodeCounters(received, decoded);
        received = next.received;
        decoded = next.decoded;
      }
    }
    const decodeStarted = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (!shouldSkipVideoDraw(pageHidden || readBackgrounded())) {
      const canvas = canvasForMonitor(monitorIndex);
      const nextWidth = frame.displayWidth || frame.codedWidth;
      const nextHeight = frame.displayHeight || frame.codedHeight;
      if (canvas.width !== nextWidth) canvas.width = nextWidth;
      if (canvas.height !== nextHeight) canvas.height = nextHeight;
      canvas.dataset.encodedWidth = String(nextWidth);
      canvas.dataset.encodedHeight = String(nextHeight);
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(frame, 0, 0);
      }
      canvas.dispatchEvent(new Event("dhd-frame"));
      if (pipSink && monitorIndex === 0) {
        try {
          pipSink.write(frame.clone());
        } catch {
          pipSink = null;
        }
      }
    }
    frame.close();
    viewerDecodeMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - decodeStarted;
    noteVideo(monitorIndex);
  };

  const resetDecoder = (monitorIndex?: number) => {
    const indexes = monitorIndex == null ? [...monitorDecoders.keys()] : [monitorIndex];
    if (indexes.length === 0) indexes.push(0);
    for (const index of indexes) {
      const state = decoderState(index);
      state.decoderReady = false;
      state.configuredCodec = "";
      state.configuredDescriptionKey = "";
      state.waitingForKeyframe = true;
      state.configuring = false;
      state.configureGeneration += 1;
      state.pendingFrame = null;
      try {
        state.decoder?.close();
      } catch {
        // ignore
      }
      state.decoder = null;
    }
  };

  const fallbackUnsupported = (nextCodec: string) => {
    decoderFailed = true;
    sendControl({
      type: "fallback-jpeg",
      reason: `Unsupported configuration for ${nextCodec}. Check isConfigSupported() and separately verify the description (if required) prior to calling configure().`,
    });
  };

  const configureSelectedDecoder = (monitorIndex: number, selected: SelectedH264DecoderConfig) => {
    const state = decoderState(monitorIndex);
    try {
      state.decoder?.close();
    } catch {
      // ignore
    }
    state.decoder = new VideoDecoder({
      output: (frame) => drawVideoFrame(monitorIndex, frame),
      error: (err) => {
        failDecode(monitorIndex, err?.message || String(err) || "VideoDecoder error");
      },
    });
    state.decoder.configure(selected.config);
    state.configuredDescriptionKey = selected.descriptionKey;
    state.decoderMode = selected.mode;
    state.decoderReady = true;
  };

  const failDecode = (monitorIndex: number, reason: string) => {
    decodeErrors += 1;
    const next = nextH264DecodeFailure(decodeFailures, reason);
    decodeFailures = next.consecutive;
    resetDecoder(monitorIndex);
    requestKeyframe(monitorIndex);
    if (next.fallback) {
      decoderFailed = true;
      sendControl({ type: "fallback-jpeg", reason: next.reason });
    }
  };

  const ensureDecoder = (monitorIndex: number, annexB: Uint8Array) => {
    if (decoderFailed || !canUseWebCodecs()) return null;
    const state = decoderState(monitorIndex);
    const description = avcDecoderDescription(annexB);
    const nextCodec = codecFromSps(annexB);
    const nextDescriptionKey = avcDescriptionKey(description);
    if (
      state.decoder &&
      shouldReuseH264Decoder({
        decoderReady: state.decoderReady,
        configuredCodec: state.configuredCodec,
        nextCodec,
        configuredDescriptionKey: state.configuredDescriptionKey,
        nextDescriptionKey,
      })
    ) {
      return state.decoder;
    }
    if (state.configuring) return null;
    const cacheKey = `${nextCodec}|${nextDescriptionKey}`;
    if (configCache.has(cacheKey)) {
      const cached = configCache.get(cacheKey) ?? null;
      if (!cached) {
        fallbackUnsupported(nextCodec);
        return null;
      }
      configureSelectedDecoder(monitorIndex, cached);
      state.configuredCodec = nextCodec;
      return state.decoder;
    }
    state.configuring = true;
    state.decoderReady = false;
    const generation = state.configureGeneration;
    void selectH264DecoderConfig(annexB).then((selected) => {
      if (closed || generation !== state.configureGeneration) return;
      state.configuring = false;
      configCache.set(cacheKey, selected);
      if (!selected) {
        fallbackUnsupported(nextCodec);
        return;
      }
      configureSelectedDecoder(monitorIndex, selected);
      state.configuredCodec = nextCodec;
      state.waitingForKeyframe = true;
      requestKeyframe(monitorIndex);
      const pending = state.pendingFrame;
      state.pendingFrame = null;
      if (pending && annexBHasIdrSpsPps(pending.annexB)) {
        state.waitingForKeyframe = false;
        decodeH264Frame(monitorIndex, pending, pending.annexB.byteLength + 9);
      }
    });
    return null;
  };

  const decodeH264Frame = (monitorIndex: number, frame: H264Frame, payloadBytes: number) => {
    const state = decoderState(monitorIndex);
    const active = state.decoder;
    if (!active || !state.decoderReady) return;
    const data = h264ChunkData(state.decoderMode, frame.annexB);
    if (data.byteLength === 0 && !annexBHasIdrSpsPps(frame.annexB)) return;
    const keyframe = Boolean(frame.keyframe || annexBHasIdrSpsPps(frame.annexB));
    if (!keyframe && (active.decodeQueueSize ?? 0) > 1) {
      viewerDropped += 1;
      return;
    }
    try {
      active.decode(
        new EncodedVideoChunk({
          type: annexBHasIdrSpsPps(frame.annexB) || frame.keyframe ? "key" : "delta",
          timestamp: frame.timestampMs * 1000,
          data,
        }),
      );
      decodeFailures = h264DecodeFailureCount(decodeFailures, "queued");
      codec = "H.264";
      bytes += payloadBytes;
    } catch (err) {
      failDecode(monitorIndex, err instanceof Error ? err.message : String(err));
    }
  };

  const drawH264 = (payload: Uint8Array, monitorIndex = 0) => {
    const frame = parseH264Frame(payload);
    if (!frame) return;
    const backgrounded = pageHidden || readBackgrounded();
    if (decodePaused || shouldPauseDecode(backgrounded, featureFlags().hiddenTab)) {
      hiddenLatest.set(monitorIndex, { payload, jpeg: false });
      viewerDropped += 1;
      return;
    }
    const keyframe = Boolean(frame.keyframe || annexBHasIdrSpsPps(frame.annexB));
    if (shouldDropUntilLiveKeyframe({ awaitingLiveKeyframe, keyframe })) {
      viewerDropped += 1;
      droppedPreKey += 1;
      return;
    }
    if (awaitingLiveKeyframe) awaitingLiveKeyframe = false;
    const state = decoderState(monitorIndex);
    if (
      !shouldCountReceivedFrame({
        hiddenTabEnabled: featureFlags().hiddenTab,
        waitingForKeyframe: state.waitingForKeyframe,
        configuring: state.configuring,
        awaitingLiveKeyframe: false,
        keyframe,
      })
    ) {
      viewerDropped += 1;
      droppedPreKey += 1;
      if (state.configuring && !keyframe) {
        state.waitingForKeyframe = true;
        requestKeyframe(monitorIndex, "wait-keyframe");
      } else if (!keyframe) {
        requestKeyframe(monitorIndex, "wait-keyframe");
      }
      return;
    }
    received += 1;
    noteReceived(monitorIndex);
    if (decoderFailed) {
      requestKeyframe(monitorIndex, "decoder-error");
      return;
    }
    if (state.configuring) {
      if (annexBHasIdrSpsPps(frame.annexB)) state.pendingFrame = frame;
      else {
        state.waitingForKeyframe = true;
        requestKeyframe(monitorIndex, "wait-keyframe");
      }
      return;
    }
    const plan = h264DecodePlan({ decoderReady: state.decoderReady, waitingForKeyframe: state.waitingForKeyframe, annexB: frame.annexB });
    if (plan.action === "wait-keyframe") {
      requestKeyframe(monitorIndex, "wait-keyframe");
      return;
    }
    state.waitingForKeyframe = false;
    if (keyframe) pendingGapBaseline = true;
    if (!state.decoderReady || annexBHasIdrSpsPps(frame.annexB)) {
      state.pendingFrame = frame;
      const active = ensureDecoder(monitorIndex, frame.annexB);
      if (!active || !state.decoderReady) return;
      state.pendingFrame = null;
    }
    decodeH264Frame(monitorIndex, frame, payload.byteLength);
  };

  const handleMedia = (raw: ArrayBuffer | Uint8Array) => {
    noteActivity();
    const packet = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const frame = assembler.push(packet);
    if (!frame) return;
    if (frame.kind === MediaKind.json) {
      try {
        handleJson(JSON.parse(new TextDecoder().decode(frame.payload)) as { type?: string; codec?: string; reason?: string; error?: string; locked?: boolean; captureWarning?: string; monitors?: DesktopMonitorRect[]; encodePath?: string; capturePath?: string; streamerVersion?: string; streamerHash?: string; monitorPaths?: Record<string, string>; activeMonitor?: number; fpsCap?: Record<string, number>; idle?: Record<string, boolean>; monitorStats?: Record<string, { fps?: number; bitrateKbps?: number; idle?: boolean; encoder?: string; convertPath?: string; fallbackReason?: string; adapterVendor?: number }>; slowBy?: string; featureFlags?: Record<string, boolean>; audioUnderruns?: number; audioConcealed?: number; audioBufferMs?: number });
      } catch {
        // Ignore malformed mixer payloads.
      }
      return;
    }
    const target = mediaDecodeTarget(frame.kind);
    if (target === "audio") {
      bytes += frame.payload.byteLength;
      playPcm(frame.payload, frame.kind === MediaKind.audioADPCM || frame.kind === MediaKind.micADPCM, frame.kind === MediaKind.micAudio || frame.kind === MediaKind.micADPCM);
      return;
    }
    if (target === "h264") {
      const media = unwrapMonitorMedia(frame.kind, frame.payload);
      drawH264(media.payload, media.monitorIndex);
      return;
    }
    if (target === "jpeg") {
      const media = unwrapMonitorMedia(frame.kind, frame.payload);
      const backgrounded = pageHidden || readBackgrounded();
      if (decodePaused || shouldPauseDecode(backgrounded, featureFlags().hiddenTab)) {
        hiddenLatest.set(media.monitorIndex, { payload: media.payload, jpeg: true });
        viewerDropped += 1;
        return;
      }
      if (awaitingLiveKeyframe) awaitingLiveKeyframe = false;
      drawJpeg(canvasForMonitor(media.monitorIndex), media.payload);
      noteFrame(media.payload.byteLength, "JPEG", media.monitorIndex);
    }
  };

  const handleAudioMedia = (raw: ArrayBuffer | Uint8Array) => {
    noteActivity();
    const packet = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const frame = audioAssembler.push(packet);
    if (!frame) return;
    const target = mediaDecodeTarget(frame.kind);
    if (target !== "audio") return;
    bytes += frame.payload.byteLength;
    playPcm(frame.payload, frame.kind === MediaKind.audioADPCM || frame.kind === MediaKind.micADPCM, frame.kind === MediaKind.micAudio || frame.kind === MediaKind.micADPCM);
  };

  const closeAudioSocket = () => {
    if (audioRetryTimer != null) {
      window.clearTimeout(audioRetryTimer);
      audioRetryTimer = null;
    }
    const current = audioSocket;
    audioSocket = null;
    if (!current) return;
    current.onclose = null;
    current.onerror = null;
    current.onmessage = null;
    try {
      current.close();
    } catch {
      // ignore
    }
  };

  const openAudioSocket = () => {
    if (closed) return;
    closeAudioSocket();
    const next = new WebSocket(
      webrtcViewerSocketUrl({ protocol: proto, host: window.location.host, sessionId: options.sessionId, audio: true }),
    );
    next.binaryType = "arraybuffer";
    audioSocket = next;
    next.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) handleAudioMedia(event.data);
    };
    next.onclose = (event) => {
      if (audioSocket === next) audioSocket = null;
      if (closed) return;
      if (isViewerReplaced({ code: event.code }) || event.code === VIEWER_REPLACED_CODE) {
        closed = true;
        options.onReplaced?.();
        return;
      }
      if (
        !shouldRetryAudioSocket({
          sessionClosed: closed,
          videoOpen: socket.readyState === WebSocket.OPEN,
          replaced: false,
          retriesUsed: audioRetries,
        })
      ) {
        return;
      }
      audioRetries += 1;
      audioRetryTimer = window.setTimeout(() => {
        audioRetryTimer = null;
        openAudioSocket();
      }, AUDIO_WS_RETRY_MS);
    };
  };
  openAudioSocket();

  channel.onopen = () => {
    transport = "webrtc";
    options.onTransport?.("webrtc");
    requestKeyframe();
    options.onControlOpen?.();
  };
  channel.onclose = () => {
    if (closed) return;
    if (live) {
      if (options.onStall) options.onStall();
      else options.onDisconnect();
    }
  };
  channel.onmessage = (msg) => {
    if (typeof msg.data === "string") {
      try {
        handleJson(JSON.parse(msg.data) as { type?: string; codec?: string; reason?: string; error?: string; locked?: boolean; captureWarning?: string; monitors?: DesktopMonitorRect[]; encodePath?: string; capturePath?: string; streamerVersion?: string; streamerHash?: string; monitorPaths?: Record<string, string>; activeMonitor?: number; fpsCap?: Record<string, number>; idle?: Record<string, boolean> });
      } catch {
        // ignore
      }
      return;
    }
    handleMedia(msg.data as ArrayBuffer);
  };

  pc.onicecandidate = (event) => {
    if (event.candidate) sendSignal({ type: "ice", candidate: event.candidate });
  };
  pc.oniceconnectionstatechange = () => {
    if (shouldFallbackToWebSocket({ dataChannelOpen: channel.readyState === "open", elapsedMs: Date.now() - startedAt, iceState: pc.iceConnectionState })) {
      enableWsFallback();
    }
    if (!live) return;
    if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
      clearIceGrace();
      return;
    }
    if (iceStateNeedsGrace(pc.iceConnectionState)) {
      scheduleIceGrace();
      return;
    }
    if (closed) return;
    if (iceStateFailed(pc.iceConnectionState)) noteFatalOrStall();
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "connected" && channel.readyState === "open") requestKeyframe();
    if ((pc.connectionState === "failed" || pc.connectionState === "disconnected") && !live) {
      enableWsFallback();
      return;
    }
    if (!live || transport !== "webrtc") return;
    if (pc.connectionState === "connected") {
      clearIceGrace();
      return;
    }
    if (pc.connectionState === "disconnected") {
      scheduleIceGrace();
      enableWsFallback();
      return;
    }
    if (pc.connectionState === "failed") {
      if (!closed) noteFatalOrStall();
      enableWsFallback();
    }
  };

  socket.onmessage = async (event) => {
    if (event.data instanceof ArrayBuffer) {
      handleMedia(event.data);
      return;
    }
    const msg = JSON.parse(String(event.data)) as {
      type?: string;
      sdp?: string;
      candidate?: RTCIceCandidateInit;
      error?: string;
      mode?: string;
      codec?: string;
      reason?: string;
    };
    if (msg.type === "hello") {
      sendControl({ type: "config", monitor: options.monitor ?? "all", quality: options.quality ?? 6, fps: options.fps === 30 ? 30 : 60 });
      requestKeyframe();
      if (!canUseWebCodecs()) sendControl({ type: "fallback-jpeg", reason: "WebCodecs VideoDecoder unavailable" });
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      sendSignal({ type: "offer", sdp: offer.sdp });
      return;
    }
    if (msg.type === "answer" && msg.sdp) {
      await pc.setRemoteDescription({ type: "answer", sdp: msg.sdp });
      return;
    }
    if (msg.type === "ice" && msg.candidate) {
      await pc.addIceCandidate(msg.candidate);
      return;
    }
    if (msg.type === "transport" && (msg.mode === "ws" || msg.mode === "webrtc")) {
      transport = msg.mode;
      options.onTransport?.(msg.mode);
      return;
    }
    handleJson(msg);
  };
  socket.onerror = () => {
    if (!live) options.onError("WebRTC signaling failed");
  };
  socket.onclose = (event) => {
    if (closed) return;
    if (isViewerReplaced({ code: event.code }) || event.code === VIEWER_REPLACED_CODE) {
      closed = true;
      closeAudioSocket();
      options.onReplaced?.();
      return;
    }
    if (event.code === 4404) {
      options.onSessionGone?.();
      if (!live) options.onError("WebRTC session not found");
      else options.onStall?.();
      return;
    }
    if (!live) options.onError("WebRTC signaling closed before the viewer connected");
    else if (options.onStall) options.onStall();
    else options.onDisconnect();
  };

  const runViewerTick = () => {
    if (closed) return;
    noteActivity();
    pingSentAt = Date.now();
    sendControl({ type: "ping" });
    void pc.getStats().then((stats) => {
      stats.forEach((row) => {
        const pair = row as { type?: string; state?: string; currentRoundTripTime?: number };
        if (pair.type === "candidate-pair" && pair.state === "succeeded" && typeof pair.currentRoundTripTime === "number" && pair.currentRoundTripTime > 0) {
          networkRttMs = Math.round(pair.currentRoundTripTime * 1000);
        }
      });
    }).catch(() => undefined);
    sendControl({
      type: "viewer-stats",
      rttMs: viewerRttMs,
      networkRttMs: networkRttMs,
      viewerDecodeMs,
      viewerDropped,
      viewerFps: lastFps,
      droppedPreKey,
    });
    if (!audioDiagAt || Date.now() - audioDiagAt >= 2000) {
      audioDiagAt = Date.now();
      void pc.getStats().then((stats) => {
        const rtcTracks = readRtcAudioStats(stats);
        const diag: ViewerAudioDiag = {
          at: Date.now(),
          rtcTracks,
          rtcAudio: rtcTracks.length > 0 ? "present" : "none",
          desktopPackets: desktopAudioPackets,
          micPackets: micAudioPackets,
          path: splitMic ? "split" : "mixed",
        };
        audioDiagText = formatAudioDiag(diag);
        sendControl({ type: "viewer-stats", audioReport: true, audioDiag: audioDiagText });
      }).catch(() => undefined);
    }
    if (!audioReportAt || Date.now() - audioReportAt >= 10000) {
      audioReportAt = Date.now();
      const audio = readViewerAudioCounters();
      sendControl({
        type: "viewer-stats",
        rttMs: viewerRttMs,
        audioBufferMs: Math.round(audio.bufferDepthMs),
        audioUnderruns: audio.underruns,
        audioConcealMs: Math.round(audio.concealmentMs ?? 0),
        audioResyncs: audio.resyncs ?? 0,
        packetLoss: viewerDropped,
        audioReport: true,
      });
    }
    emitStats();
    if (!live) return;
    const now = Date.now();
    const backgrounded = pageHidden || readBackgrounded();
    if (shouldReconnectForLiveness({
      live,
      now,
      lastBeat,
      hidden: backgrounded,
      hiddenTabEnabled: featureFlags().hiddenTab,
      resumeGraceUntil,
    })) {
      noteFatalOrStall();
      return;
    }
    if (decodePaused || shouldPauseDecode(backgrounded, featureFlags().hiddenTab)) return;
    maybeLagResync(now);
    if (awaitingLiveKeyframe) return;
    for (const [monitorIndex, state] of monitorDecode) {
      const decision = decodeStallDecision({
        now,
        lastReceivedAt: state.lastReceivedAt,
        lastDecodedAt: state.lastDecodedAt,
        keyframeAttempts: state.keyframeAttempts,
        stallMs: DECODE_STALL_MS,
      });
      if (decision.requestKeyframe) {
        state.keyframeAttempts += 1;
        requestKeyframe(monitorIndex, "decode-stall");
      } else if (decision.reconnect) {
        noteFatalOrStall();
        return;
      }
    }
  };
  const heartbeat: HeartbeatClock = startViewerHeartbeat(runViewerTick, 1000);
  const fallbackTimer = window.setTimeout(() => {
    if (shouldFallbackToWebSocket({ dataChannelOpen: channel.readyState === "open", elapsedMs: Date.now() - startedAt, iceState: pc.iceConnectionState })) {
      enableWsFallback();
    }
  }, WS_FALLBACK_MS);
  const firstFrameKeyframeTimer = window.setTimeout(() => {
    if (closed || live) return;
    requestKeyframe();
    enableWsFallback();
  }, FIRST_FRAME_KEYFRAME_MS);
  const viewerTimer = window.setTimeout(() => {
    if (featureFlags().hiddenTab && (pageHidden || readBackgrounded())) return;
    if (viewerConnectTimedOut({ live, elapsedMs: Date.now() - startedAt })) {
      options.onError("WebRTC connected but no video frame arrived. Retry, request a keyframe, or fall back to VNC.");
    }
  }, VIEWER_TIMEOUT_MS);

  const canvas = options.canvas;
  const viewGate = createViewOnlyGate(options.viewOnly);
  const clickTrack = createClickToTrack(options.clickToTrack ?? true);
  clickTrack.setViewOnly(options.viewOnly);
  let lastMoveAt = 0;
  let macCtrlHeld = false;
  let suppressRemoteKeysUntil = 0;
  const suppressedRemoteKeys = new Set<string>();
  const macViewer = isMacViewer();
  const wheelScaler = createWheelScaler();
  const controlRoot: HTMLElement | Window = options.stage ?? canvas;
  const sendInput = (payload: unknown) => {
    if (!viewGate.allowsInput()) return;
    sendControl(payload);
  };
  const tileMonitorFor = (target: EventTarget | null): DesktopMonitorRect | null => {
    if (!(target instanceof HTMLCanvasElement)) return null;
    const id = target.dataset.monitorId;
    if (!id) return null;
    return monitors.find((item) => item.id === id) ?? null;
  };
  const pointFromEvent = (event: MouseEvent, target: EventTarget | null) => {
    if (!(target instanceof HTMLCanvasElement)) return null;
    const tile = tileMonitorFor(target);
    return mapPointerToDesktop({
      clientX: event.clientX,
      clientY: event.clientY,
      rect: target.getBoundingClientRect(),
      sourceWidth: target.width || canvas.width,
      sourceHeight: target.height || canvas.height,
      fit: tile || layout === "side" ? "cover" : "contain-top",
      monitors,
      activeMonitor,
      tileMonitor: tile,
    });
  };
  const applyCursor = () => {
    const cursor = !viewGate.allowsInput() ? "default" : clickTrack.shouldSendMove() ? "crosshair" : "pointer";
    canvas.style.cursor = cursor;
    canvas.title = clickTrack.cue();
    options.stage?.querySelectorAll("canvas").forEach((node) => {
      (node as HTMLCanvasElement).style.cursor = cursor;
      (node as HTMLCanvasElement).title = clickTrack.cue();
    });
  };
  const onMove = (event: Event) => {
    if (!clickTrack.shouldSendMove()) return;
    const mouse = event as MouseEvent;
    const point = pointFromEvent(mouse, event.target);
    if (!point) return;
    const now = Date.now();
    if (now - lastMoveAt < 16) return;
    lastMoveAt = now;
    sendInput({ type: "mouse", x: point.x, y: point.y });
  };
  const onDown = (event: Event) => {
    const mouse = event as MouseEvent;
    const point = pointFromEvent(mouse, event.target);
    if (!point) return;
    clickTrack.onCanvasDown();
    applyCursor();
    sendInput({ type: "mouse", x: point.x, y: point.y });
    sendInput({ type: "button", button: mouse.button, down: true });
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest(".log-drawer, .log-float, .terminal-pane, .xterm")) {
      active.blur();
    }
    if (canvas instanceof HTMLElement) canvas.focus();
  };
  const onWindowDown = (event: Event) => {
    const target = event.target;
    if (target instanceof HTMLCanvasElement && (target === canvas || Boolean(target.dataset.monitorId))) return;
    clickTrack.onOutside();
    applyCursor();
  };
  const onBlur = () => {
    clickTrack.onBlur();
    applyCursor();
  };
  const onUp = (event: Event) => {
    const mouse = event as MouseEvent;
    sendInput({ type: "button", button: mouse.button, down: false });
  };
  const onWheel = (event: Event) => {
    if (!viewGate.allowsInput()) return;
    const wheel = event as WheelEvent;
    if (!(event.target instanceof HTMLCanvasElement)) return;
    if (!wheel.shiftKey) return;
    event.preventDefault();
    const point = pointFromEvent(wheel, event.target);
    if (point) sendInput({ type: "mouse", x: point.x, y: point.y });
    const delta = wheelScaler.consume(wheel.deltaY, wheel.deltaMode);
    if (delta !== 0) sendInput({ type: "wheel", delta });
  };
  const onContextMenu = (event: Event) => {
    if (!viewGate.allowsInput()) return;
    if (!(event.target instanceof HTMLCanvasElement)) return;
    event.preventDefault();
  };
  const injectKey = (name: string, down: boolean) => {
    sendInput({ type: "key", key: name, down });
  };
  const sendPasteClipboard = () => {
    const clipboard = navigator.clipboard;
    if (!clipboard?.readText) return;
    void clipboard.readText().then((text) => {
      if (text) sendControl({ type: "clipboard", text });
    }).catch(() => undefined);
  };
  const suppressZoomModifierKeys = (keys: string[], holdMs = 400) => {
    suppressedRemoteKeys.clear();
    for (const name of keys) suppressedRemoteKeys.add(name);
    suppressRemoteKeysUntil = Date.now() + holdMs;
  };
  const shouldSuppressRemoteKey = (key: string) => {
    if (Date.now() > suppressRemoteKeysUntil) return false;
    return suppressedRemoteKeys.has(key);
  };
  const onKey = (event: Event) => {
    const key = event as KeyboardEvent;
    if (!viewGate.allowsInput() || key.defaultPrevented || isTypingTarget(key.target) || shouldBlockRemoteKeyboard(key.target)) return;
    if (shouldSuppressRemoteKey(key.key)) {
      key.preventDefault();
      return;
    }
    const down = key.type === "keydown";
    if (macViewer && (key.key === "Meta" || key.key === "OS")) {
      if (!down && macCtrlHeld) {
        injectKey("Control", false);
        macCtrlHeld = false;
      }
      key.preventDefault();
      return;
    }
    const mapped = mapViewerKeyEvent(key, macViewer);
    if (mapped.remapMetaToCtrl) {
      if (down && !macCtrlHeld) {
        injectKey("Control", true);
        macCtrlHeld = true;
      }
      if (mapped.pasteShortcut && down) sendPasteClipboard();
      injectKey(mapped.key, down);
      key.preventDefault();
      return;
    }
    if (mapped.pasteShortcut && down) sendPasteClipboard();
    injectKey(key.key, down);
    if (key.key === "Tab" || key.key.startsWith("Arrow") || key.key === " " || mapped.pasteShortcut) key.preventDefault();
  };
  applyCursor();
  controlRoot.addEventListener("mousemove", onMove);
  controlRoot.addEventListener("mousedown", onDown);
  controlRoot.addEventListener("mouseup", onUp);
  controlRoot.addEventListener("wheel", onWheel, { passive: false });
  controlRoot.addEventListener("contextmenu", onContextMenu);
  const onVisibility = () => {
    const hidden = document.visibilityState === "hidden";
    if (hidden) {
      enterBackground();
      return;
    }
    pageHidden = false;
    if (wasHidden || shouldResyncOnVisible({ wasHidden, visible: true })) resumeFromBackground();
  };
  const onFocus = () => {
    // Focus returning to a still-visible viewer must not resume or request a keyframe.
  };
  const onFreeze = () => {
    pageFrozen = true;
    if (featureFlags().hiddenTab) enterBackground();
  };
  const onPageShow = () => {
    pageFrozen = false;
    if (document.visibilityState === "hidden") return;
    if (wasHidden || pageHidden) resumeFromBackground();
  };
  window.addEventListener("keydown", onKey);
  window.addEventListener("keyup", onKey);
  window.addEventListener("mousedown", onWindowDown);
  window.addEventListener("blur", onBlur);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("focus", onFocus);
  document.addEventListener("freeze", onFreeze);
  document.addEventListener("resume", onPageShow);
  window.addEventListener("pagehide", onFreeze);
  window.addEventListener("pageshow", onPageShow);

  return {
    send: (payload: unknown) => {
      const msg = payload as { type?: string };
      if (msg?.type === "config") resetDecoder();
      if ((msg?.type === "mouse" || msg?.type === "button" || msg?.type === "wheel" || msg?.type === "key") && !viewGate.allowsInput()) {
        return;
      }
      sendControl(payload);
    },
    setMaster: (_volume: number, _muted: boolean) => {
      // Desktop volume and mute are applied in the streamer mix. The viewer gain stays at unity so the mic remains audible.
      localMuted = false;
      ensureAudio();
      applyLocalGain();
    },
    setLocalMuted: (_muted: boolean) => {
      // Desktop mute is streamer-side. Do not zero the mixed stream, which also carries the mic.
      localMuted = false;
      ensureAudio();
      applyLocalGain();
    },
    setRoomBoost: (enabled: boolean) => {
      listenMode = enabled ? "room" : "voice";
      ensureAudio();
      roomListen?.setMode(listenMode);
    },
    setListenMode: (mode: ListenMode) => {
      listenMode = mode === "room" ? "room" : "voice";
      ensureAudio();
      roomListen?.setMode(listenMode);
    },
    setSeparateMic: (_enabled: boolean) => {
      // Playback follows mic packets when a streamer sends them. The toggle only
      // asks the streamer to split; it must not hide mic packets from an older split streamer.
    },
    setNetworkRtt: (rttMs: number) => {
      if (rttMs > 0) networkRttMs = rttMs;
    },
    setDecodePaused: (paused: boolean) => {
      if (decodePaused === paused) return;
      decodePaused = paused;
      if (paused) {
        wasHidden = true;
        if (featureFlags().hiddenTab) resumeCoalesce = noteResumeBackground(resumeCoalesce);
        hiddenLatest.clear();
        if (!featureFlags().hiddenTab) flushAudioBacklog();
        return;
      }
      hiddenLatest.clear();
      resumeFromBackground();
    },
    suppressZoomModifierKeys,
    requestPictureInPicture: () => requestViewerPip(options.video ?? null),
    setViewOnly: (next: boolean) => {
      viewGate.setViewOnly(next);
      clickTrack.setViewOnly(next);
      applyCursor();
    },
    setClickToTrack: (enabled: boolean) => {
      clickTrack.setEnabled(enabled);
      applyCursor();
    },
    setInputContext: (next) => {
      if (next.monitors) {
        monitors = next.monitors;
        // Capture order is the packet index. A physically sorted list would draw
        // the track onto the wrong tile.
        if (streamMonitors.length === 0) streamMonitors = next.monitors;
      }
      if (next.monitor) activeMonitor = next.monitor;
      if (next.layout) layout = next.layout;
      applyCursor();
    },
    close: () => {
      closed = true;
      heartbeat.stop();
      pipSink?.close();
      pipSink = null;
      window.clearTimeout(fallbackTimer);
      window.clearTimeout(firstFrameKeyframeTimer);
      window.clearTimeout(viewerTimer);
      clearIceGrace();
      player?.close();
      player = null;
      micPlayer?.close();
      micPlayer = null;
      htmlAudioRoute?.cleanup();
      htmlAudioRoute = null;
      resetDesktopAudioDiagnostics();
      controlRoot.removeEventListener("mousemove", onMove);
      controlRoot.removeEventListener("mousedown", onDown);
      controlRoot.removeEventListener("mouseup", onUp);
      controlRoot.removeEventListener("wheel", onWheel);
      controlRoot.removeEventListener("contextmenu", onContextMenu);
      clickTrack.onDisconnect();
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKey);
      window.removeEventListener("mousedown", onWindowDown);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("freeze", onFreeze);
      document.removeEventListener("resume", onPageShow);
      window.removeEventListener("pagehide", onFreeze);
      window.removeEventListener("pageshow", onPageShow);
      resetDecoder();
      try {
        channel.close();
      } catch {
        // ignore
      }
      pc.close();
      closeAudioSocket();
      socket.close();
      try {
        gain?.disconnect();
      } catch {
        // ignore
      }
      gain = null;
    },
  };
}

function drawJpeg(canvas: HTMLCanvasElement, bytes: Uint8Array): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: "image/jpeg" });
  const url = URL.createObjectURL(blob);
  const image = new Image();
  image.onload = () => {
    canvas.width = image.width;
    canvas.height = image.height;
    canvas.getContext("2d")?.drawImage(image, 0, 0);
    URL.revokeObjectURL(url);
  };
  image.src = url;
}
