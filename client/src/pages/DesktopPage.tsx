import RFB from "@novnc/novnc";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router-dom";
import { api, archiveRawUrl } from "../api";
import { AudioMixer, DEFAULT_MIXER, type MixerState } from "../components/AudioMixer";
import { RdChip, RdIcon } from "../components/RdChip";
import { withHostParam } from "../hostQuery";
import { useDesktopSession } from "../components/DesktopSessionContext";
import { useHostPicker } from "../components/HostPicker";
import { useHosts } from "../components/HostContext";
import { Lightbox } from "../components/Lightbox";
import { DESKTOP_STAGES, SCREENSHOT_STAGES, StageLoader } from "../components/StageLoader";
import { useRelay } from "../components/RelayContext";
import { attachWebrtcViewer, type WebrtcViewerHandle } from "../webrtcSession";
import { createReconnectController, VIEWER_REPLACED_MESSAGE, type ReconnectController, type ReconnectReason } from "../webrtcReconnect";
import { remoteDesktopProgressDetail } from "../webrtcTransport";
import { closeDesktopAudio, desktopAudioState, subscribeDesktopAudioState, unlockDesktopAudio } from "../desktopAudio";
import { primaryMonitorId, shouldShowUnmutePrompt } from "../desktopInput";
import { BOTTOM_MARGIN_MAX_PX, BOTTOM_MARGIN_PRESET_PX, MIXER_SLIDER_DEBOUNCE_MS, PROBLEM_PILL_HOLD_MS, STAGE_HEIGHT_MIN_PX, STREAMER_UPDATE_NOTICE, THEATER_VIEWPORT_BOTTOM_INSET_PX, VIEWER_CANVAS_CLASS, ZOOM_ENCODE_DEBOUNCE_MS, activeMonitorTileClass, canRefreshDisplays, clampBottomMargin, clampStageHeightPx, fitAspectInBox, formatLiveStats, formatMonitorDisplayName, formatMonitorTileLabel, formatMonitorTileTooltip, holdLastDecodedFrame, holdMixerControls, holdProblemPills, isTypingTarget, liveViewerStatusLabel, mixerControlHeld, mixerDeltaMessages, mixerSliderOnlyChange, monitorPickerVisible, nativeCanvasHidden, playerBottomReservePx, playerFitSize, playerSizeAtWidth, readClickToTrack, resizedPlayerSize, sideBySideLayoutVisible, sideBySideRowLayout, sideBySideTheaterRowLayout, tileEncodeUpscaleWarning, usablePlayerWidthPref, streamerNeedsUpdate, viewerProblemPills, vncLiveStats, vncSingleMonitorNote, webrtcViewerUsesCrop, writeClickToTrack, type ProblemPill } from "../desktopUi";
import { clampZoom } from "../desktopView";
import { featureFlags, readFeatureFlagsFromSearch } from "../featureFlags";
import {
  chooseFollowIndex,
  defaultPriorityMode,
  dwellClick,
  dwellHover,
  emptyDwell,
  followViewKind,
  priorityModeLabel,
  rectVisibleArea,
  readPriorityFromSearch,
  resolvePriorityMonitor,
  type DwellState,
  type PriorityMode,
} from "../viewerPriority";
import { shouldPauseDecodeWhileAway, shouldShowMiniPlayer } from "../keepSession";
import { viewerIsBackgrounded } from "../visibilitySession";
import { isConsoleInputTarget } from "../floatConsole";
import { decodeCatchingUp } from "../webrtcLiveness";
import {
  formatHotkey,
  hotkeyFromEvent,
  loadViewOnlyHotkey,
  matchesHotkey,
  saveViewOnlyHotkey,
  type HotkeyBinding,
} from "../hotkey";
import { monitorStatRow, screenshotCacheUrl, sortMonitorsByPhysical, streamerMonitorIndex } from "../monitorLayout";
import type { CachedCapture, DeviceIdentity, JobRecord, MonitorLayout } from "../types";
import {
  readAdvStatistics,
  readStageHeightForViewport,
  DEFAULT_ZOOM_BINDINGS,
  bindingFromKeyboard,
  bindingFromMouse,
  readZoomBindings,
  readZoomWheelModifier,
  remoteKeysForZoomModifier,
  writeAdvStatistics,
  writeStageHeightForViewport,
  writeZoomBindings,
  zoomActionForKeyboard,
  zoomActionForMouse,
  zoomBindingLabel,
  zoomBindingUsesMouseButton,
  zoomWheelModifierLabel,
  type ZoomBindAction,
  type ZoomBindings,
  type ZoomWheelModifier,
} from "../viewerLocalPrefs";
import { ZoomViewport } from "../components/ZoomViewport";
import { micButtonCapture } from "../micSync";
import { clampSplitRatio, SPLIT_DEFAULT, swapSplitRatio } from "../desktopView";
import {
  applyMixerPrefs,
  applySavedSessions,
  loadViewerPrefs,
  mixerPrefsFromState,
  saveViewerPrefs,
  savedSessionRestoreMessages,
  waitForViewerPrefs,
  type FitMode,
} from "../viewerPrefs";
import { combinedMonitorAspect, resolveSelectedMonitor, shouldAcceptMonitorList } from "../desktopMonitors";
import { isDesktopViewerRoute, sessionViewOnly, shouldEnterMiniPlayer } from "../desktopViewOnly";
import {
  applyDisplayChoice,
  displayDropdownValue,
  restoreDesktopView,
  snapshotDesktopView,
  viewerZoomShortcut,
  type DesktopViewSnapshot,
} from "../desktopViewRestore";

interface MonitorBounds {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
  adapterVendor?: number;
  internal?: boolean;
}

interface ToolsStatus {
  ready: boolean;
  hint: string;
  dir: string;
}

interface VncProgress {
  id: string;
  status: "running" | "succeeded" | "failed";
  stage: string;
  label: string;
  percent: number;
  startedAt: string;
  error: string | null;
  sessionId: string | null;
  password: string | null;
  monitors: MonitorBounds[];
}

type SessionStatus = "Idle" | "Connecting" | "Live" | "Stalled" | "Disconnected";
type Engine = "webrtc" | "vnc";

type PlayerDrag = {
  pointerId: number;
  startX: number;
  lastX: number;
  startWidth: number;
  fit: { width: number; height: number };
  maxWidth: number;
  aspect: number;
  dual: boolean;
  frame: number;
};

type StageHeightDrag = {
  pointerId: number;
  startY: number;
  lastY: number;
  startHeight: number;
  maxHeight: number;
  frame: number;
};

function scrollOffsetAbove(el: HTMLElement): number {
  for (let node = el.parentElement; node; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node.scrollTop;
  }
  return window.scrollY;
}

export function DesktopPage({
  popout = false,
  persist = false,
  mobile = false,
  sessionVisible = true,
  landscapeTheater = false,
  landscapeUi = false,
  onToggleLandscapeUi,
}: {
  popout?: boolean;
  persist?: boolean;
  mobile?: boolean;
  sessionVisible?: boolean;
  landscapeTheater?: boolean;
  landscapeUi?: boolean;
  onToggleLandscapeUi?: () => void;
}) {
  const { selected } = useHostPicker();
  const { reloadHosts } = useHosts();
  const { relayEnabled } = useRelay();
  const location = useLocation();
  const desktopSession = useDesktopSession();
  const theaterMode = desktopSession.theaterMode;
  const setTheaterMode = desktopSession.setTheaterMode;
  const onDesktopRoute = isDesktopViewerRoute({ popout, mobile, pathname: location.pathname }) && sessionVisible;
  const screenRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const webrtcRef = useRef<WebrtcViewerHandle | null>(null);
  const [tools, setTools] = useState<ToolsStatus | null>(null);
  const [webrtcTools, setWebrtcTools] = useState<ToolsStatus | null>(null);
  const [engine, setEngine] = useState<Engine>("webrtc");
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [mixerOpen, setMixerOpen] = useState(false);
  const [mixer, setMixer] = useState<MixerState>(DEFAULT_MIXER);
  const mixerHolds = useRef<Record<string, number>>({});
  const mixerSendTimer = useRef<number | null>(null);
  const pendingMixerSend = useRef<MixerState | null>(null);
  const hostEpochRef = useRef(0);
  const hostIdRef = useRef<string | undefined>(undefined);
  const [captureWarning, setCaptureWarning] = useState<string | null>(null);
  const [streamerLocked, setStreamerLocked] = useState<boolean | null>(null);
  const [wideViewport, setWideViewport] = useState(() => (typeof window === "undefined" ? true : window.innerWidth >= 1024));
  const [transport, setTransport] = useState<"webrtc" | "ws" | null>(null);
  const [liveStats, setLiveStats] = useState<{
    fps: number;
    mbps: number;
    codec?: string;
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
    viewerLayout?: boolean;
    rttMs?: number;
    audioDiag?: string;
    targetKbps?: number;
    bitrateScale?: number;
    abrState?: string;
  } | null>(null);
  const [hostActiveMonitor, setHostActiveMonitor] = useState<number | null>(null);
  const [labStreamerHash, setLabStreamerHash] = useState<string | null>(null);
  const [audioSuspended, setAudioSuspended] = useState(false);
  const [localMuted, setLocalMuted] = useState(false);
  const setDesktopAudioOn = (on: boolean) => {
    const muted = !on;
    setLocalMuted(false);
    webrtcRef.current?.setLocalMuted(false);
    setMixer((prev) => ({ ...prev, muted, masterTouched: true }));
    webrtcRef.current?.send({ type: "mixer-master", master: mixerRef.current.master, muted });
    if (selected?.id) void saveViewerPrefs(selected.id, { desktopAudio: on, mixer: mixerPrefsFromState({ ...mixerRef.current, muted, masterTouched: true }, savedMixerPrefsRef.current) });
  };
  const [clipboardOpen, setClipboardOpen] = useState(false);
  const savedMonitorRef = useRef("all");
  const savedViewRef = useRef<DesktopViewSnapshot | null>(null);
  const miniPlayerActiveRef = useRef(false);
  const layoutRef = useRef<"native" | "side">("side");
  const priorityModeRef = useRef<PriorityMode>("follow");
  const pinIndexRef = useRef<number | null>(null);
  const liveRef = useRef(false);
  const reconnectRef = useRef<ReconnectController | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [status, setStatus] = useState<SessionStatus>("Idle");
  const [viewOnly, setViewOnly] = useState(true);
  const [clickToTrack, setClickToTrack] = useState(() => readClickToTrack());
  const [replacedByViewer, setReplacedByViewer] = useState(false);
  const [quality, setQuality] = useState(relayEnabled ? 4 : 6);
  const [fps, setFps] = useState(60);
  const [monitors, setMonitors] = useState<MonitorBounds[]>([]);
  const [monitor, setMonitor] = useState("all");
  const [layout, setLayout] = useState<"native" | "side">("side");
  const queryPriority = readPriorityFromSearch(location.search);
  const [priorityMode, setPriorityMode] = useState<PriorityMode>(() => queryPriority.mode ?? defaultPriorityMode(featureFlags().viewerPriority));
  const [followIndex, setFollowIndex] = useState<number | null>(() => (queryPriority.mode !== "pin" ? queryPriority.monitor : null));
  const [pinIndex, setPinIndex] = useState<number | null>(() => queryPriority.monitor);
  const pinMonitorIdRef = useRef<string | null>(null);
  const [viewZoomed, setViewZoomed] = useState(false);
  const [splitRatio, setSplitRatio] = useState(SPLIT_DEFAULT);
  const [fitMode, setFitMode] = useState<FitMode>("window");
  const [theaterPlayer, setTheaterPlayer] = useState(false);
  const setTheaterPlayerMode = (next: boolean) => {
    setTheaterPlayer(next);
    setTheaterMode(next);
  };
  const [moreOpen, setMoreOpen] = useState(false);
  const [moreAlignRight, setMoreAlignRight] = useState(true);
  const moreRef = useRef<HTMLDivElement>(null);
  const [bottomMargin, setBottomMargin] = useState(BOTTOM_MARGIN_PRESET_PX);
  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: Event) => {
      if (moreRef.current?.contains(event.target as Node)) return;
      setMoreOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen]);
  const [zoomMode, setZoomMode] = useState(false);
  const [advStatistics, setAdvStatistics] = useState(() => readAdvStatistics());
  const [zoomWheelModifier] = useState<ZoomWheelModifier>(() => readZoomWheelModifier());
  const [zoomBindings, setZoomBindings] = useState<ZoomBindings>(() => readZoomBindings());
  const [zoomCapture, setZoomCapture] = useState<ZoomBindAction | null>(null);
  const zoomBindingsRef = useRef(zoomBindings);
  zoomBindingsRef.current = zoomBindings;
  const zoomCaptureRef = useRef(zoomCapture);
  zoomCaptureRef.current = zoomCapture;
  const [viewportHeight, setViewportHeight] = useState(() => (typeof window === "undefined" ? 800 : window.innerHeight));
  const [viewerZoom, setViewerZoom] = useState(1);
  const [tileZoom, setTileZoom] = useState<Record<string, number>>({});
  const [stageBox, setStageBox] = useState({ width: 0, height: 0 });
  const [stageTop, setStageTop] = useState(0);
  const [playerWidthPref, setPlayerWidthPref] = useState(0);
  const [dualWidthPref, setDualWidthPref] = useState(0);
  const playerDragRef = useRef<PlayerDrag | null>(null);
  const stageHeightDragRef = useRef<StageHeightDrag | null>(null);
  const topBarRef = useRef<HTMLDivElement | null>(null);
  const theaterStageHostRef = useRef<HTMLDivElement | null>(null);
  const remoteBarRef = useRef<HTMLDivElement | null>(null);
  const [theaterBox, setTheaterBox] = useState({ width: 0, height: 0 });
  const [remoteBarHeight, setRemoteBarHeight] = useState(36);
  const [stageHeightPref, setStageHeightPref] = useState(0);
  const theaterLayout = theaterMode || theaterPlayer;
  const playerAvailableHeight = Math.max(160, viewportHeight - stageTop - playerBottomReservePx({ theater: theaterLayout, bottomMargin }));
  const [videoSize, setVideoSize] = useState({ width: 0, height: 0 });
  const [problemPills, setProblemPills] = useState<ProblemPill[]>([]);
  const problemClearRef = useRef<Record<string, number>>({});
  const pageRef = useRef<HTMLDivElement>(null);
  const zoomKeyAtRef = useRef(0);
  const zoomEncodeTimer = useRef<number | null>(null);
  const holdFrameRef = useRef<HTMLCanvasElement>(null);
  const holdUntilFrameRef = useRef(false);
  const [splitResetVisible, setSplitResetVisible] = useState(false);
  const splitDragRef = useRef(false);
  const splitHoldTimer = useRef<number | null>(null);
  const splitBoxRef = useRef<HTMLDivElement>(null);
  const dwellRef = useRef<DwellState>(emptyDwell());
  const hoverIndexRef = useRef<number | null>(null);
  const tileZoomRef = useRef<Record<string, number>>({});
  const prefsReadyRef = useRef(false);
  const prefsLoadRef = useRef<Promise<void> | null>(null);
  const savedMixerPrefsRef = useRef<ReturnType<typeof mixerPrefsFromState> | null>(null);
  const restoredAppKeysRef = useRef(new Set<string>());
  const connectingLockRef = useRef(false);
  const detectingLockRef = useRef(false);
  const monitorsRef = useRef<MonitorBounds[]>([]);
  const streamerMonitorsRef = useRef<MonitorBounds[]>([]);
  const savedViewOnlyRef = useRef(true);
  const [clipboard, setClipboard] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [progress, setProgress] = useState<VncProgress | null>(null);
  const [shots, setShots] = useState<string[]>([]);
  const [shotStatus, setShotStatus] = useState("");
  const [shotRunning, setShotRunning] = useState(false);
  const [shotOpen, setShotOpen] = useState(false);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [device, setDevice] = useState<DeviceIdentity | null>(null);
  const shotPollRef = useRef<number | null>(null);
  const shotAliveRef = useRef(true);
  const [hotkey, setHotkey] = useState<HotkeyBinding>(() => loadViewOnlyHotkey());
  const [recordingHotkey, setRecordingHotkey] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const qualityTouched = useRef(false);
  const [preview, setPreview] = useState(true);
  const [previewCache, setPreviewCache] = useState<CachedCapture | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [controlsOpen, setControlsOpen] = useState(false);
  const [landscapePillDimmed, setLandscapePillDimmed] = useState(false);
  const mobilePrimaryApplied = useRef(false);
  const viewOnlyRef = useRef(viewOnly);
  const clickToTrackRef = useRef(clickToTrack);
  const replacedRef = useRef(false);
  const qualityRef = useRef(quality);
  const fpsRef = useRef(fps);
  const monitorRef = useRef(monitor);
  const mixerRef = useRef(mixer);
  viewOnlyRef.current = viewOnly;
  clickToTrackRef.current = clickToTrack;
  qualityRef.current = quality;
  fpsRef.current = fps;
  monitorRef.current = monitor;
  layoutRef.current = layout;
  priorityModeRef.current = priorityMode;
  pinIndexRef.current = pinIndex;
  mixerRef.current = mixer;
  sessionIdRef.current = sessionId;
  monitorsRef.current = monitors;

  useEffect(() => {
    void api<ToolsStatus>("/api/vnc/tools").then(setTools);
    void api<ToolsStatus>("/api/webrtc/tools").then(setWebrtcTools);
  }, []);

  useEffect(() => {
    shotAliveRef.current = true;
    return () => {
      shotAliveRef.current = false;
      if (shotPollRef.current != null) window.clearTimeout(shotPollRef.current);
      shotPollRef.current = null;
    };
  }, []);

  const refreshDevice = (fresh = false) => {
    if (!selected?.status?.online) {
      setDevice(null);
      return;
    }
    const epoch = hostEpochRef.current;
    const hostId = selected.id;
    void api<{ device: DeviceIdentity }>(`/api/hosts/${hostId}/device${fresh ? "?fresh=1" : ""}`)
      .then((data) => {
        if (hostEpochRef.current !== epoch) return;
        setDevice(data.device);
      })
      .catch(() => undefined);
  };

  useEffect(() => {
    refreshDevice(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, selected?.status?.online]);

  useEffect(() => {
    if (status !== "Live" && status !== "Stalled" && !connecting) return;
    const timer = window.setInterval(() => refreshDevice(true), 8000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, status, connecting]);

  useEffect(() => {
    void api<{ sha256?: string | null; shortHash?: string | null }>("/api/webrtc/tools")
      .then((tools) => setLabStreamerHash(tools.shortHash ?? tools.sha256 ?? null))
      .catch(() => setLabStreamerHash(null));
  }, []);

  useEffect(() => {
    const onResize = () => setWideViewport(window.innerWidth >= 1024);
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    if (!qualityTouched.current) setQuality(relayEnabled ? 4 : 6);
  }, [relayEnabled]);

  useEffect(() => {
    if (!liveRef.current) return;
    webrtcRef.current?.send({ type: "config", monitor, quality, fps, lowData: relayEnabled });
  }, [monitor, quality, fps, relayEnabled]);

  const applyMonitorList = (next: MonitorBounds[], options: { live?: boolean; fromStreamer?: boolean } = {}) => {
    const sorted = sortMonitorsByPhysical(next);
    if (!shouldAcceptMonitorList(monitorsRef.current, sorted, options)) return;
    // Only a streamer list is in capture order. An SSH list is already sorted by
    // physical position, and using that order sends pin and caps to the wrong display.
    if (options.fromStreamer) streamerMonitorsRef.current = next;
    monitorsRef.current = sorted;
    setMonitors(sorted);
    setMonitor((prev) => resolveSelectedMonitor(prev, sorted));
    if (options.fromStreamer && pinMonitorIdRef.current) {
      const pinned = streamerMonitorIndex(next, pinMonitorIdRef.current);
      if (pinned >= 0) setPinIndex(pinned);
    }
  };
  const captureIndexOf = (id: string) => {
    const index = streamerMonitorIndex(streamerMonitorsRef.current, id);
    return index >= 0 ? index : monitors.findIndex((row) => row.id === id);
  };
  const captureMonitors = () => (streamerMonitorsRef.current.length > 0 ? streamerMonitorsRef.current : monitors);

  const detectMonitors = async () => {
    if (!selected) return;
    if (!canRefreshDisplays({ online: Boolean(selected.status?.online), live: liveRef.current || status === "Live", connecting })) return;
    if (detectingLockRef.current) return;
    detectingLockRef.current = true;
    const epoch = hostEpochRef.current;
    setDetecting(true);
    try {
      const data = await api<{ monitors: MonitorBounds[]; source?: string }>(`/api/hosts/${selected.id}/vnc/monitors`);
      if (hostEpochRef.current !== epoch) return;
      applyMonitorList(data.monitors, { live: liveRef.current, fromStreamer: data.source === "streamer" });
      if (liveRef.current) webrtcRef.current?.send({ type: "refresh-displays" });
    } catch {
      // Keep the last known layout if the lightweight query fails.
    } finally {
      detectingLockRef.current = false;
      if (hostEpochRef.current === epoch) setDetecting(false);
    }
  };

  useEffect(() => {
    hostEpochRef.current += 1;
    const previousHost = hostIdRef.current;
    hostIdRef.current = selected?.id;
    reconnectRef.current?.dispose();
    reconnectRef.current = null;
    webrtcRef.current?.close();
    webrtcRef.current = null;
    rfbRef.current?.disconnect();
    rfbRef.current = null;
    closeDesktopAudio();
    const previousSession = sessionIdRef.current;
    sessionIdRef.current = null;
    liveRef.current = false;
    setSessionId(null);
    setConnecting(false);
    connectingLockRef.current = false;
    setTransport(null);
    setHasFrame(false);
    setStatus("Idle");
    setSessionError(null);
    setLiveStats(null);
    setMixer(DEFAULT_MIXER);
    setMixerOpen(false);
    setSplitRatio(SPLIT_DEFAULT);
    setFitMode("window");
    setTheaterPlayerMode(false);
    setPlayerWidthPref(0);
    setDualWidthPref(0);
    prefsReadyRef.current = false;
    prefsLoadRef.current = null;
    savedMixerPrefsRef.current = null;
    restoredAppKeysRef.current = new Set();
    connectingLockRef.current = false;
    detectingLockRef.current = false;
    monitorsRef.current = [];
    streamerMonitorsRef.current = [];
    setDevice(null);
    setStreamerLocked(null);
    setCaptureWarning(null);
    setPreview(true);
    setPreviewCache(null);
    setMonitors([]);
    setMonitor("all");
    setProgress(null);
    mobilePrimaryApplied.current = false;
    setViewOnly(true);
    const canvas = canvasRef.current;
    if (canvas) {
      const ctx = canvas.getContext("2d");
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
    }
    if (previousSession && previousHost) {
      void api(`/api/hosts/${previousHost}/webrtc/stop`, { method: "POST", body: JSON.stringify({ sessionId: previousSession }) }).catch(() => undefined);
      void api(`/api/hosts/${previousHost}/vnc/stop`, { method: "POST", body: JSON.stringify({ sessionId: previousSession }) }).catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id]);

  useEffect(() => {
    mobilePrimaryApplied.current = false;
  }, [selected?.id]);

  useEffect(() => {
    const hostId = selected?.id;
    if (!hostId) return;
    let cancelled = false;
    const load = loadViewerPrefs(hostId).then((prefs) => {
      if (cancelled || hostIdRef.current !== hostId) return;
      if (prefs.mixer) {
        savedMixerPrefsRef.current = mixerPrefsFromState(applyMixerPrefs(DEFAULT_MIXER, prefs.mixer), prefs.mixer);
        setMixer((prev) => applyMixerPrefs(prev, prefs.mixer));
        const live = webrtcRef.current;
        if (live) {
          const restored = applyMixerPrefs(mixerRef.current, prefs.mixer);
          live.send({ type: "mixer-master", master: restored.master, muted: restored.muted });
          live.send({
            type: "mixer-mic",
            captureMic: restored.captureMic,
            micVolume: restored.micVolume,
            micDevice: restored.micDevice,
            micBoost: restored.micBoost,
            micAgc: restored.micAgc,
            autoDuck: restored.autoDuck,
            voiceIsolation: restored.voiceIsolation,
            voiceIsolationMode: restored.voiceIsolationMode,
            separateMic: false,
            noiseAwareAgc: false,
          });
          live.setListenMode(restored.listenMode === "room" ? "room" : "voice");
          live.send({ type: "mixer-output", outputDevice: restored.outputDevice });
          live.setMaster(restored.master, restored.muted);
          live.setListenMode(restored.listenMode === "room" ? "room" : "voice");
          for (const message of savedSessionRestoreMessages(mixerRef.current.sessions, savedMixerPrefsRef.current)) {
            live.send(message);
          }
        }
      }
      if (typeof prefs.splitRatio === "number") setSplitRatio(clampSplitRatio(prefs.splitRatio));
      setPlayerWidthPref(usablePlayerWidthPref(prefs.playerWidth));
      setDualWidthPref(usablePlayerWidthPref(prefs.dualWidth));
      if (prefs.fitMode === "width" || prefs.fitMode === "window") setFitMode(prefs.fitMode);
      if (typeof prefs.theaterPlayer === "boolean") setTheaterPlayerMode(prefs.theaterPlayer);
      if (prefs.bottomMargin != null) setBottomMargin(clampBottomMargin(prefs.bottomMargin));
      if (typeof prefs.desktopAudio === "boolean") {
        setLocalMuted(false);
        webrtcRef.current?.setLocalMuted(false);
        setMixer((prev) => ({ ...prev, muted: !prefs.desktopAudio, masterTouched: true }));
        webrtcRef.current?.send({ type: "mixer-master", master: mixerRef.current.master, muted: !prefs.desktopAudio });
      } else if (prefs.mixer?.muted) {
        setLocalMuted(false);
        webrtcRef.current?.setLocalMuted(false);
        webrtcRef.current?.send({ type: "mixer-master", master: mixerRef.current.master, muted: true });
      }
      prefsReadyRef.current = true;
    });
    prefsLoadRef.current = load.then(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [selected?.id]);

  useEffect(() => {
    if (!mobile || monitors.length === 0 || mobilePrimaryApplied.current) return;
    mobilePrimaryApplied.current = true;
    setMonitor(primaryMonitorId(monitors));
  }, [mobile, monitors]);

  useEffect(() => {
    const epoch = hostEpochRef.current;
    if (selected) void detectMonitors();
    if (selected) {
      void api<{ latest: CachedCapture | null }>(`/api/hosts/${selected.id}/screenshots/cache`)
        .then((data) => {
          if (hostEpochRef.current !== epoch) return;
          setPreviewCache(data.latest);
        })
        .catch(() => {
          if (hostEpochRef.current !== epoch) return;
          setPreviewCache(null);
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, selected?.status?.online]);

  const closeViewer = () => {
    webrtcRef.current?.close();
    webrtcRef.current = null;
  };

  const disconnect = async (options?: { preserveAudio?: boolean }) => {
    reconnectRef.current?.dispose();
    reconnectRef.current = null;
    rfbRef.current?.disconnect();
    rfbRef.current = null;
    closeViewer();
    if (!options?.preserveAudio) closeDesktopAudio();
    const activeSession = sessionIdRef.current;
    if (selected && activeSession) {
      const path = engine === "webrtc" ? "webrtc" : "vnc";
      await api(`/api/hosts/${selected.id}/${path}/stop`, { method: "POST", body: JSON.stringify({ sessionId: activeSession }) }).catch(() => undefined);
    }
    sessionIdRef.current = null;
    setSessionId(null);
    setConnecting(false);
    connectingLockRef.current = false;
    setTransport(null);
    liveRef.current = false;
    setStatus((prev) => (prev === "Idle" ? "Idle" : "Disconnected"));
  };

  const attachViewer = (started: { sessionId: string; password: string; monitors: MonitorBounds[] }) => {
    if (!screenRef.current) return;
    setSessionId(started.sessionId);
    if (started.monitors.length > 0) applyMonitorList(started.monitors, { fromStreamer: true });
    setPreview(false);
    setProgress((prev) => (prev ? { ...prev, stage: "viewer", label: "Connecting VNC viewer", percent: 96 } : prev));
    const proto = window.location.protocol === "https:" ? "wss" : "ws";
    const url = `${proto}://${window.location.host}/ws/vnc?sessionId=${encodeURIComponent(started.sessionId)}`;
    const rfb = new RFB(screenRef.current, url, { credentials: { password: started.password } });
    rfb.scaleViewport = true;
    rfb.viewOnly = sessionViewOnly({ viewOnly: viewOnlyRef.current, miniPlayerActive: miniPlayerActiveRef.current });
    rfb.qualityLevel = quality;
    setLiveStats({ fps: 0, mbps: 0, codec: quality <= 3 ? "VNC/JPEG" : "VNC/Tight" });
    let vncFrames = 0;
    let vncBytes = 0;
    let vncStatsAt = Date.now();
    let sawVncFrame = false;
    const markVncFrame = () => {
      if (rfbRef.current !== rfb) return;
      vncFrames += 1;
      if (!sawVncFrame) {
        sawVncFrame = true;
        liveRef.current = true;
        setHasFrame(true);
        setStatus("Live");
        setConnecting(false);
        connectingLockRef.current = false;
        setProgress((prev) => (prev ? { ...prev, percent: 100, label: "Remote Desktop connected" } : prev));
      }
      const now = Date.now();
      if (now - vncStatsAt >= 1000) {
        setLiveStats(vncLiveStats(vncFrames, vncBytes, now - vncStatsAt, quality));
        vncFrames = 0;
        vncBytes = 0;
        vncStatsAt = now;
      }
    };
    const hooked = rfb as unknown as {
      _display?: { flip: (...args: unknown[]) => void };
      _sock?: { _websocket?: { onmessage: ((event: MessageEvent) => void) | null } };
    };
    if (hooked._display?.flip) {
      const origFlip = hooked._display.flip.bind(hooked._display);
      hooked._display.flip = (...args: unknown[]) => {
        origFlip(...args);
        markVncFrame();
      };
    }
    const socket = hooked._sock?._websocket;
    if (socket) {
      const prevMessage = socket.onmessage;
      socket.onmessage = (event: MessageEvent) => {
        const data = event.data;
        if (data instanceof ArrayBuffer) vncBytes += data.byteLength;
        else if (ArrayBuffer.isView(data)) vncBytes += data.byteLength;
        prevMessage?.call(socket, event);
      };
    }
    rfb.addEventListener("connect", () => {
      setProgress((prev) => (prev ? { ...prev, percent: 98, label: "Waiting for first VNC frame" } : prev));
    });
    rfb.addEventListener("disconnect", () => {
      setStatus("Disconnected");
      setConnecting(false);
      connectingLockRef.current = false;
      liveRef.current = false;
    });
    rfb.addEventListener("clipboard", (event) => {
      if (event.detail?.text) setClipboard(event.detail.text);
    });
    rfbRef.current = rfb;
  };

  const viewerBackgroundedNow = () =>
    viewerIsBackgrounded({
      visibilityState: typeof document !== "undefined" ? document.visibilityState : "visible",
      hiddenTabEnabled: featureFlags().hiddenTab,
    });

  const failSession = (message: string) => {
    if (featureFlags().hiddenTab && viewerBackgroundedNow() && sessionIdRef.current) {
      reconnectRef.current?.requestReconnect("error", reconnectRef.current.generation());
      return;
    }
    setConnecting(false);
    connectingLockRef.current = false;
    setStatus("Disconnected");
    setSessionError(message);
    setProgress((prev) => (prev ? { ...prev, error: message } : prev));
    void reloadHosts().catch(() => undefined);
  };

  const restoreLive = (generation: number, frame = false) => {
    if (replacedRef.current) return;
    if (reconnectRef.current && !reconnectRef.current.isCurrent(generation)) return;
    if (!frame) return;
    reconnectRef.current?.noteLive(generation);
    liveRef.current = true;
    setHasFrame(true);
    setStatus((prev) => (prev === "Live" ? prev : "Live"));
    setConnecting(false);
    connectingLockRef.current = false;
    setSessionError((prev) => (prev == null ? prev : null));
  };

  const exhaustReconnect = () => {
    reconnectRef.current?.cancelPending();
    closeViewer();
    closeDesktopAudio();
    liveRef.current = false;
    setConnecting(false);
    connectingLockRef.current = false;
    setStatus("Disconnected");
    setLiveStats({ fps: 0, mbps: 0, codec: "H.264" });
  };

  const attachViewerGeneration = async (session: string, generation: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    closeViewer();
    let viewerFailed = false;
    const handle = await attachWebrtcViewer({
      sessionId: session,
      canvas,
      video: videoRef.current,
      stage: stageRef.current,
      viewOnly: sessionViewOnly({ viewOnly: viewOnlyRef.current, miniPlayerActive: miniPlayerActiveRef.current }),
      clickToTrack: clickToTrackRef.current,
      monitors: captureMonitors(),
      layout,
      onReplaced: () => {
        if (!reconnectRef.current?.isCurrent(generation)) return;
        replacedRef.current = true;
        reconnectRef.current.markReplaced();
        closeViewer();
        liveRef.current = false;
        setHasFrame(false);
        setConnecting(false);
        connectingLockRef.current = false;
        setReplacedByViewer(true);
        setStatus("Disconnected");
        setSessionError(null);
        setLiveStats({ fps: 0, mbps: 0, codec: "H.264" });
      },
      onLive: () => restoreLive(generation, true),
      onControlOpen: () => {
        if (!reconnectRef.current?.isCurrent(generation)) return;
        const restore = mixerRef.current;
        handle.send({ type: "mixer-master", master: restore.master, muted: restore.muted });
        handle.send({
          type: "mixer-mic",
          captureMic: restore.captureMic,
          micVolume: restore.micVolume,
          micDevice: restore.micDevice,
          micBoost: restore.micBoost,
          micAgc: restore.micAgc,
          autoDuck: restore.autoDuck,
          voiceIsolation: restore.voiceIsolation,
          voiceIsolationMode: restore.voiceIsolationMode,
          separateMic: false,
          noiseAwareAgc: false,
        });
      },
      onFrame: () => restoreLive(generation, true),
      onStatus: (payload) => {
        if (!reconnectRef.current?.isCurrent(generation)) return;
        if (typeof payload.locked === "boolean") setStreamerLocked(payload.locked);
        if (payload.captureWarning) setCaptureWarning(payload.captureWarning);
        else if (payload.type === "status" && !payload.captureWarning) setCaptureWarning(null);
        if (payload.monitors && payload.monitors.length > 0) applyMonitorList(payload.monitors as MonitorBounds[], { live: true, fromStreamer: true });
        if (typeof payload.activeMonitor === "number") setHostActiveMonitor(payload.activeMonitor);
      },
      onDisconnect: () => {
        if (replacedRef.current) return;
        if (!reconnectRef.current?.isCurrent(generation)) return;
        if (!liveRef.current) {
          if (featureFlags().hiddenTab && viewerBackgroundedNow()) {
            reconnectRef.current.requestReconnect("disconnect", generation);
            return;
          }
          failSession("WebRTC viewer disconnected before video started");
          return;
        }
        reconnectRef.current.requestReconnect("disconnect", generation);
      },
      onStall: () => {
        if (replacedRef.current) return;
        if (!reconnectRef.current?.isCurrent(generation)) return;
        reconnectRef.current.requestReconnect("stall", generation);
      },
      onSessionGone: () => {
        if (replacedRef.current) return;
        if (!reconnectRef.current?.isCurrent(generation)) return;
        reconnectRef.current.requestReconnect("session-gone", generation);
      },
      onTransport: (mode) => {
        if (!reconnectRef.current?.isCurrent(generation)) return;
        setTransport(mode);
      },
      onStats: (stats) => {
        if (!reconnectRef.current?.isCurrent(generation)) return;
        setLiveStats({ ...stats, viewerLayout: featureFlags().viewerLayout });
        if (typeof stats.activeMonitor === "number") setHostActiveMonitor(stats.activeMonitor);
      },
      quality: qualityRef.current,
      fps: fpsRef.current,
      monitor: monitorRef.current,
      master: mixerRef.current.master,
      muted: mixerRef.current.muted,
      onMixer: (payload) => {
        if (!reconnectRef.current?.isCurrent(generation)) return;
        applyMixerPayload(payload);
      },
      onMixerError: (message) => {
        if (!reconnectRef.current?.isCurrent(generation)) return;
        setMixer((prev) => ({ ...prev, error: message }));
      },
      onError: (message) => {
        if (!reconnectRef.current?.isCurrent(generation)) return;
        if (!liveRef.current) {
          if (featureFlags().hiddenTab && viewerBackgroundedNow()) {
            reconnectRef.current.requestReconnect("error", generation);
            return;
          }
          viewerFailed = true;
          closeViewer();
          failSession(message);
          return;
        }
        reconnectRef.current.requestReconnect("error", generation);
      },
    });
    if (viewerFailed || !reconnectRef.current?.isCurrent(generation)) {
      handle.close();
      return;
    }
    webrtcRef.current = handle;
    const restore = mixerRef.current;
    handle.send({ type: "mixer-master", master: restore.master, muted: restore.muted });
    handle.send({
      type: "mixer-mic",
      captureMic: restore.captureMic,
      micVolume: restore.micVolume,
      micDevice: restore.micDevice,
      micBoost: restore.micBoost,
      micAgc: restore.micAgc,
      autoDuck: restore.autoDuck,
      voiceIsolation: restore.voiceIsolation,
      voiceIsolationMode: restore.voiceIsolationMode,
      separateMic: false,
      noiseAwareAgc: false,
    });
    handle.setListenMode(restore.listenMode === "room" ? "room" : "voice");
    handle.send({ type: "mixer-output", outputDevice: restore.outputDevice });
    handle.setMaster(restore.master, restore.muted);
    handle.setListenMode(restore.listenMode === "room" ? "room" : "voice");
    mixerHolds.current = holdMixerControls(mixerHolds.current, [
      "master",
      "muted",
      "captureMic",
      "micVolume",
      "micBoost",
      "micAgc",
      "autoDuck",
      "voiceIsolation",
      "voiceIsolationMode",
      "micDevice",
      "outputDevice",
    ]);
  };

  const waitForWebrtcSession = async () => {
    if (!selected) throw new Error("No PC selected");
    const epoch = hostEpochRef.current;
    const hostId = selected.id;
    const started = await api<{ progress: VncProgress }>(`/api/hosts/${hostId}/webrtc/start`, {
      method: "POST",
      body: JSON.stringify({ lowData: relayEnabled, flags: readFeatureFlagsFromSearch() }),
    });
    if (hostEpochRef.current !== epoch) throw new Error("Host changed");
    setProgress(started.progress);
    return await new Promise<VncProgress>((resolve, reject) => {
      const source = new EventSource(`/api/webrtc/progress/${started.progress.id}/stream`);
      source.onmessage = (event) => {
        if (hostEpochRef.current !== epoch) {
          source.close();
          reject(new Error("Host changed"));
          return;
        }
        const payload = JSON.parse(event.data) as { progress: VncProgress };
        setProgress(payload.progress);
        if (payload.progress.status === "failed") {
          source.close();
          reject(new Error(payload.progress.error || "WebRTC Remote Desktop failed"));
        }
        if (payload.progress.status === "succeeded" && payload.progress.sessionId) {
          source.close();
          resolve(payload.progress);
        }
      };
      source.onerror = () => {
        source.close();
        reject(new Error("Lost WebRTC progress stream"));
      };
    });
  };

  const ensureReconnectController = () => {
    reconnectRef.current?.dispose();
    reconnectRef.current = createReconnectController({
      closeViewer: () => {
        closeViewer();
      },
      startViewer: async (generation, _reason: ReconnectReason) => {
        const session = sessionIdRef.current;
        if (!session) {
          reconnectRef.current?.requestReconnect("session-gone", generation);
          return;
        }
        try {
          await attachViewerGeneration(session, generation);
        } catch {
          reconnectRef.current?.requestReconnect("error", generation);
        }
      },
      startFreshSession: async () => {
        try {
          const progress = await waitForWebrtcSession();
          if (!progress.sessionId) throw new Error("WebRTC session missing");
          sessionIdRef.current = progress.sessionId;
          setSessionId(progress.sessionId);
          if (progress.monitors.length > 0) applyMonitorList(progress.monitors, { fromStreamer: true });
          const generation = reconnectRef.current?.generation() ?? 1;
          await attachViewerGeneration(progress.sessionId, generation);
        } catch (err) {
          failSession(err instanceof Error ? err.message : String(err));
        }
      },
      onStalled: () => {
        setStatus("Stalled");
      },
      onExhausted: () => exhaustReconnect(),
      unlimited: featureFlags().hiddenTab,
    });
    return reconnectRef.current;
  };

  const connectWebrtc = async () => {
    if (!selected || !canvasRef.current) return;
    const progress = await waitForWebrtcSession();
    if (!progress.sessionId) throw new Error("WebRTC session missing");
    sessionIdRef.current = progress.sessionId;
    setSessionId(progress.sessionId);
    if (progress.monitors.length > 0) applyMonitorList(progress.monitors, { fromStreamer: true });
    setPreview(false);
    setHasFrame(false);
    setLiveStats({ fps: 0, mbps: 0, codec: "H.264", received: 0, decoded: 0, decodeErrors: 0 });
    setProgress((prev) => (prev ? { ...prev, stage: "viewer", label: "Connecting WebRTC viewer", percent: 100 } : prev));
    const controller = ensureReconnectController();
    const generation = controller.begin();
    await attachViewerGeneration(progress.sessionId, generation);
  };

  const connectVnc = async () => {
    if (!selected || !screenRef.current) return;
    const started = await api<{ progress: VncProgress }>(`/api/hosts/${selected.id}/vnc/start?progress=1`, {
      method: "POST",
      body: JSON.stringify({ progress: true }),
    });
    setProgress(started.progress);
    await new Promise<void>((resolve, reject) => {
      const source = new EventSource(`/api/vnc/progress/${started.progress.id}/stream`);
      source.onmessage = (event) => {
        const payload = JSON.parse(event.data) as { progress: VncProgress };
        setProgress(payload.progress);
        if (payload.progress.status === "failed") {
          source.close();
          reject(new Error(payload.progress.error || "Remote Desktop failed"));
        }
        if (payload.progress.status === "succeeded" && payload.progress.sessionId && payload.progress.password) {
          source.close();
          attachViewer({
            sessionId: payload.progress.sessionId,
            password: payload.progress.password,
            monitors: payload.progress.monitors,
          });
          resolve();
        }
      };
      source.onerror = () => {
        source.close();
        reject(new Error("Lost VNC progress stream"));
      };
    });
  };

  const connect = async (forced?: Engine) => {
    if (!selected) return;
    if (connectingLockRef.current) return;
    connectingLockRef.current = true;
    setConnecting(true);
    const nextEngine = forced ?? engine;
    if (forced) setEngine(forced);
    unlockDesktopAudio();
    setAudioSuspended(shouldShowUnmutePrompt(desktopAudioState()));
    refreshDevice(true);
    if (prefsLoadRef.current) await waitForViewerPrefs(prefsLoadRef.current);
    await disconnect({ preserveAudio: true });
    connectingLockRef.current = true;
    setConnecting(true);
    replacedRef.current = false;
    setReplacedByViewer(false);
    setHasFrame(false);
    setLiveStats(null);
    void reloadHosts().catch(() => undefined);
    void detectMonitors();
    setStatus("Connecting");
    setSessionError(null);
    try {
      if (nextEngine === "webrtc") {
        if (webrtcTools && !webrtcTools.ready) {
          throw new Error(webrtcTools.hint);
        }
        await connectWebrtc();
      } else {
        await connectVnc();
      }
    } catch (err) {
      failSession(err instanceof Error ? err.message : String(err));
    }
  };

  const grabScreenshot = async () => {
    if (!selected) return;
    setShotOpen(true);
    setShotRunning(true);
    setShotStatus("Capturing displays...");
    setShots([]);
    try {
      const data = await api<{ job: JobRecord }>(`/api/hosts/${selected.id}/screenshot`, {
        method: "POST",
        body: JSON.stringify({ relay: relayEnabled, jpeg: relayEnabled }),
      });
      const poll = async () => {
        if (!shotAliveRef.current) return;
        try {
          const current = await api<{ job: JobRecord }>(`/api/jobs/${data.job.id}`);
          if (!shotAliveRef.current) return;
          const last = current.job.lines.at(-1);
          if (last) setShotStatus(last.replace(/^\[[^\]]+\]\s*/, ""));
          if (current.job.state === "running") {
            shotPollRef.current = window.setTimeout(() => void poll(), 800);
            return;
          }
          setShotRunning(false);
          if (current.job.state === "failed") {
            setShotStatus(current.job.error || "Screenshot failed");
            return;
          }
          setShots(current.job.screenshots);
          setShotStatus(`Captured ${current.job.screenshots.length} monitor(s)`);
          if (selected) {
            const cache = await api<{ latest: CachedCapture | null }>(`/api/hosts/${selected.id}/screenshots/cache`);
            if (shotAliveRef.current) setPreviewCache(cache.latest);
          }
        } catch (err) {
          if (!shotAliveRef.current) return;
          setShotRunning(false);
          setShotStatus(err instanceof Error ? err.message : String(err));
        }
      };
      void poll();
    } catch (err) {
      setShotRunning(false);
      setShotStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const applyMixerPayload = (raw: unknown) => {
    const payloadMixer = raw as {
      sessions?: MixerState["sessions"];
      mics?: MixerState["mics"];
      outputs?: MixerState["outputs"];
      captureMic?: boolean;
      micOn?: boolean;
      micAck?: boolean;
      micVolume?: number;
      micDevice?: string;
      micBoost?: boolean;
      micAgc?: boolean;
      autoDuck?: boolean;
      voiceIsolation?: boolean;
      voiceIsolationMode?: string;
      rnnoiseAvailable?: boolean;
      detectedMic?: string;
      micRawChannels?: number;
      micArray?: boolean;
      outputDevice?: string;
      master?: number;
      muted?: boolean;
      desktopPeak?: number;
      micPeak?: number;
      micPeakDb?: number;
      micGainDb?: number;
      audioSentPps?: number;
      error?: string;
    };
    setMixer((prev) => {
      const holds = mixerHolds.current;
      const now = Date.now();
      const saved = savedMixerPrefsRef.current;
      const keepSaved = prefsReadyRef.current && saved != null;
      return {
        ...prev,
        mics: payloadMixer.mics ?? prev.mics,
        outputs: payloadMixer.outputs ?? prev.outputs,
        captureMic: micButtonCapture({
          micOn: payloadMixer.micOn,
          micAck: payloadMixer.micAck,
          held: mixerControlHeld(holds, "captureMic", now),
          previous: prev.captureMic,
          saved: keepSaved ? saved.captureMic : undefined,
          payloadCapture: payloadMixer.captureMic,
        }),
        micVolume: mixerControlHeld(holds, "micVolume", now) || keepSaved ? (keepSaved && !mixerControlHeld(holds, "micVolume", now) ? saved.micVolume : prev.micVolume) : (payloadMixer.micVolume ?? prev.micVolume),
        micDevice: mixerControlHeld(holds, "micDevice", now) || keepSaved ? (keepSaved && !mixerControlHeld(holds, "micDevice", now) ? saved.micDevice : prev.micDevice) : (payloadMixer.micDevice ?? prev.micDevice),
        micBoost: mixerControlHeld(holds, "micBoost", now) || keepSaved ? (keepSaved && !mixerControlHeld(holds, "micBoost", now) ? saved.micBoost : prev.micBoost) : (payloadMixer.micBoost ?? prev.micBoost),
        micAgc: mixerControlHeld(holds, "micAgc", now) || keepSaved ? (keepSaved && !mixerControlHeld(holds, "micAgc", now) ? saved.micAgc : prev.micAgc) : (payloadMixer.micAgc ?? prev.micAgc),
        autoDuck: mixerControlHeld(holds, "autoDuck", now) || keepSaved ? (keepSaved && !mixerControlHeld(holds, "autoDuck", now) ? saved.autoDuck : prev.autoDuck) : (payloadMixer.autoDuck ?? prev.autoDuck),
        voiceIsolation: mixerControlHeld(holds, "voiceIsolation", now) || keepSaved ? (keepSaved && !mixerControlHeld(holds, "voiceIsolation", now) ? saved.voiceIsolation : prev.voiceIsolation) : (payloadMixer.voiceIsolation ?? prev.voiceIsolation),
        voiceIsolationMode: mixerControlHeld(holds, "voiceIsolationMode", now) || keepSaved
          ? (keepSaved && !mixerControlHeld(holds, "voiceIsolationMode", now) ? saved.voiceIsolationMode : prev.voiceIsolationMode)
          : payloadMixer.voiceIsolationMode === "standard" || payloadMixer.voiceIsolationMode === "strong" || payloadMixer.voiceIsolationMode === "light"
            ? payloadMixer.voiceIsolationMode
            : prev.voiceIsolationMode,
        roomBoost: keepSaved ? saved.roomBoost : prev.roomBoost,
        separateMic: false,
        noiseAwareAgc: false,
        listenMode: keepSaved ? (saved.listenMode === "room" ? "room" : "voice") : (prev.listenMode === "room" ? "room" : "voice"),
        micRawChannels: payloadMixer.micRawChannels ?? prev.micRawChannels,
        micArray: payloadMixer.micArray ?? prev.micArray,
        rnnoiseAvailable: payloadMixer.rnnoiseAvailable ?? prev.rnnoiseAvailable,
        detectedMic: payloadMixer.detectedMic ?? prev.detectedMic,
        sessions: applySavedSessions(
          mixerControlHeld(holds, "sessions", now) ? prev.sessions : (payloadMixer.sessions ?? prev.sessions),
          savedMixerPrefsRef.current,
        ),
        outputDevice: mixerControlHeld(holds, "outputDevice", now) || keepSaved ? (keepSaved && !mixerControlHeld(holds, "outputDevice", now) ? saved.outputDevice : prev.outputDevice) : (payloadMixer.outputDevice ?? prev.outputDevice),
        master: mixerControlHeld(holds, "master", now) || keepSaved ? (keepSaved && !mixerControlHeld(holds, "master", now) ? saved.master : prev.master) : (payloadMixer.master ?? prev.master),
        muted: mixerControlHeld(holds, "muted", now) || keepSaved ? (keepSaved && !mixerControlHeld(holds, "muted", now) ? saved.muted : prev.muted) : (payloadMixer.muted ?? prev.muted),
        desktopPeak: payloadMixer.desktopPeak ?? prev.desktopPeak,
        micPeak: payloadMixer.micPeak ?? prev.micPeak,
        micPeakDb: payloadMixer.micPeakDb ?? prev.micPeakDb,
        micGainDb: payloadMixer.micGainDb ?? prev.micGainDb,
        audioSentPps: payloadMixer.audioSentPps ?? prev.audioSentPps,
        error: payloadMixer.error,
      };
    });
    const liveSessions = payloadMixer.sessions;
    if (liveSessions && webrtcRef.current) {
      for (const message of savedSessionRestoreMessages(liveSessions, savedMixerPrefsRef.current)) {
        const key = String(message.pid);
        if (restoredAppKeysRef.current.has(key)) continue;
        restoredAppKeysRef.current.add(key);
        webrtcRef.current.send(message);
      }
    }
  };

  const flushMixerSend = (next: MixerState, prev: MixerState) => {
    for (const message of mixerDeltaMessages(prev, next)) {
      webrtcRef.current?.send(message);
      if (message.type === "mixer-master") {
        webrtcRef.current?.setMaster(next.master, next.muted);
      }
    }
  };

  const applyMixer = (next: MixerState) => {
    const keys: string[] = [];
    if (next.master !== mixer.master) keys.push("master");
    if (next.muted !== mixer.muted) keys.push("muted");
    if (next.captureMic !== mixer.captureMic) keys.push("captureMic");
    if (next.micVolume !== mixer.micVolume) keys.push("micVolume");
    if (next.micBoost !== mixer.micBoost) keys.push("micBoost");
    if (next.micAgc !== mixer.micAgc) keys.push("micAgc");
    if (next.autoDuck !== mixer.autoDuck) keys.push("autoDuck");
    if (next.voiceIsolation !== mixer.voiceIsolation) keys.push("voiceIsolation");
    if (next.voiceIsolationMode !== mixer.voiceIsolationMode) keys.push("voiceIsolationMode");
    if (Boolean(next.roomBoost) !== Boolean(mixer.roomBoost)) keys.push("roomBoost");
    if (Boolean(next.separateMic) !== Boolean(mixer.separateMic)) keys.push("separateMic");
    if (Boolean(next.noiseAwareAgc) !== Boolean(mixer.noiseAwareAgc)) keys.push("noiseAwareAgc");
    if (next.micDevice !== mixer.micDevice) keys.push("micDevice");
    if (next.outputDevice !== mixer.outputDevice) keys.push("outputDevice");
    if (JSON.stringify(next.sessions) !== JSON.stringify(mixer.sessions)) keys.push("sessions");
    mixerHolds.current = holdMixerControls(mixerHolds.current, keys);
    const prev = mixer;
    setMixer({ ...next, error: undefined });
    webrtcRef.current?.setListenMode(next.listenMode === "room" ? "room" : "voice");
    if (next.muted !== prev.muted) {
      setLocalMuted(false);
      webrtcRef.current?.setLocalMuted(false);
      webrtcRef.current?.send({ type: "mixer-master", master: next.master, muted: next.muted });
    }
    if (selected?.id && prefsReadyRef.current) {
      savedMixerPrefsRef.current = mixerPrefsFromState(next, savedMixerPrefsRef.current);
      void saveViewerPrefs(selected.id, { mixer: savedMixerPrefsRef.current, splitRatio, fitMode });
    }
    if (mixerSliderOnlyChange(prev, next)) {
      pendingMixerSend.current = next;
      if (mixerSendTimer.current != null) window.clearTimeout(mixerSendTimer.current);
      mixerSendTimer.current = window.setTimeout(() => {
        const pending = pendingMixerSend.current;
        mixerSendTimer.current = null;
        pendingMixerSend.current = null;
        if (pending) flushMixerSend(pending, prev);
      }, MIXER_SLIDER_DEBOUNCE_MS);
      return;
    }
    if (mixerSendTimer.current != null) {
      window.clearTimeout(mixerSendTimer.current);
      mixerSendTimer.current = null;
      pendingMixerSend.current = null;
    }
    flushMixerSend(next, prev);
  };

  const sendClipboard = (text: string) => {
    rfbRef.current?.clipboardPasteFrom(text);
    webrtcRef.current?.send({ type: "clipboard", text });
  };

  useEffect(() => {
    const gated = sessionViewOnly({ viewOnly, miniPlayerActive: miniPlayerActiveRef.current });
    if (rfbRef.current) rfbRef.current.viewOnly = gated;
    webrtcRef.current?.setViewOnly(gated);
  }, [viewOnly]);

  useEffect(() => {
    writeClickToTrack(clickToTrack);
    webrtcRef.current?.setClickToTrack(clickToTrack);
  }, [clickToTrack]);

  useEffect(() => {
    webrtcRef.current?.setInputContext({ monitors: captureMonitors(), monitor, layout });
  }, [monitors, monitor, layout]);

  useEffect(() => {
    webrtcRef.current?.setNetworkRtt(selected?.status?.latencyMs ?? 0);
  }, [selected?.status?.latencyMs, liveStats?.rttMs]);

  useEffect(() => {
    if (rfbRef.current) rfbRef.current.qualityLevel = quality;
  }, [quality]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target) || isConsoleInputTarget(event.target) || isConsoleInputTarget(document.activeElement)) return;
      if (recordingHotkey) {
        const next = hotkeyFromEvent(event);
        if (!next) return;
        event.preventDefault();
        event.stopPropagation();
        setHotkey(next);
        saveViewOnlyHotkey(next);
        setRecordingHotkey(false);
        return;
      }
      if (!matchesHotkey(event, hotkey)) return;
      event.preventDefault();
      event.stopPropagation();
      setViewOnly((prev) => !prev);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [hotkey, recordingHotkey]);

  useEffect(
    () => () => {
      if (!persist) void disconnect();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    const sync = () => setAudioSuspended(shouldShowUnmutePrompt(desktopAudioState()));
    sync();
    const unsubscribe = subscribeDesktopAudioState(sync);
    const timer = window.setInterval(sync, 400);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
    };
  }, [status, connecting]);

  useEffect(() => {
    webrtcRef.current?.setLocalMuted(false);
  }, [localMuted]);

  useEffect(() => {
    const syncPause = () => {
      const sessionLive = status === "Live" || status === "Stalled";
      const miniPlayerVisible = shouldShowMiniPlayer({
        keepSession: featureFlags().keepSession,
        live: sessionLive,
        onDesktop: onDesktopRoute,
      });
      webrtcRef.current?.setDecodePaused(shouldPauseDecodeWhileAway({
        keepSession: featureFlags().keepSession,
        onDesktopRoute,
        documentHidden: viewerIsBackgrounded({
          visibilityState: typeof document !== "undefined" ? document.visibilityState : "visible",
          hiddenTabEnabled: featureFlags().hiddenTab,
        }),
        miniPlayerVisible,
      }));
    };
    syncPause();
    document.addEventListener("visibilitychange", syncPause);
    return () => {
      document.removeEventListener("visibilitychange", syncPause);
    };
  }, [onDesktopRoute, status, sessionVisible]);

  useEffect(() => {
    if (!persist || mobile) return;
    const awayFromDesktop = !onDesktopRoute && (status === "Live" || status === "Stalled");
    if (awayFromDesktop) {
      if (!miniPlayerActiveRef.current) {
        savedViewRef.current = snapshotDesktopView({
          monitor: monitorRef.current,
          layout: layoutRef.current,
          priorityMode: priorityModeRef.current,
          pinIndex: pinIndexRef.current,
          pinMonitorId: pinMonitorIdRef.current,
          viewOnly: viewOnlyRef.current,
        });
        savedMonitorRef.current = savedViewRef.current.monitor;
        savedViewOnlyRef.current = savedViewRef.current.viewOnly;
        miniPlayerActiveRef.current = true;
        const primary = primaryMonitorId(monitors);
        if (primary) setMonitor(primary);
        if (!featureFlags().keepSession) setViewOnly(true);
      }
      if (!featureFlags().keepSession || shouldEnterMiniPlayer({ persist, mobile, onDesktopRoute, status })) {
        if (!featureFlags().keepSession) {
          webrtcRef.current?.setViewOnly(true);
          if (rfbRef.current) rfbRef.current.viewOnly = true;
        }
      }
      return;
    }
    if (onDesktopRoute && miniPlayerActiveRef.current) {
      miniPlayerActiveRef.current = false;
      const restored = restoreDesktopView(savedViewRef.current);
      setMonitor(restored.monitor || savedMonitorRef.current || "all");
      setLayout(restored.layout);
      setPriorityMode(restored.priorityMode);
      setPinIndex(restored.pinIndex);
      pinMonitorIdRef.current = restored.pinMonitorId;
      if (!featureFlags().keepSession) {
        setViewOnly(restored.viewOnly);
        webrtcRef.current?.setViewOnly(restored.viewOnly);
        if (rfbRef.current) rfbRef.current.viewOnly = restored.viewOnly;
      }
    }
  }, [persist, mobile, onDesktopRoute, status, monitors]);

  useEffect(() => {
    if (!persist) return;
    desktopSession.publish(
      {
        live: status === "Live" || status === "Stalled",
        hostId: selected?.id ?? null,
        hostName: selected?.name ?? "Remote PC",
        streamerHash: liveStats?.streamerHash ?? null,
        streamerVersion: liveStats?.streamerVersion ?? null,
        sessionId,
        canvas: canvasRef.current,
        monitors: sortMonitorsByPhysical(monitors),
        monitor,
        mixer,
        localMuted,
        viewOnly,
        engine,
        status,
        layout,
      },
      {
        setMonitor,
        applyMixer,
        refreshMixer: () => webrtcRef.current?.send({ type: "mixer-refresh" }),
        disconnect: () => {
          void disconnect();
        },
        setLocalMuted,
        setViewOnly,
        sendRemote: (payload: unknown) => {
          if (sessionViewOnly({ viewOnly: viewOnlyRef.current, miniPlayerActive: miniPlayerActiveRef.current })) return;
          webrtcRef.current?.send(payload);
        },
      },
    );
  }, [persist, status, selected?.id, selected?.name, monitors, monitor, mixer, localMuted, viewOnly, engine, layout, liveStats?.streamerHash, liveStats?.streamerVersion, sessionId]);

  const loadPreview = async () => {
    if (!selected) return;
    setPreview(true);
    setPreviewBusy(true);
    try {
      const cache = await api<{ latest: CachedCapture | null }>(`/api/hosts/${selected.id}/screenshots/cache`);
      if (cache.latest) {
        setPreviewCache(cache.latest);
        return;
      }
      await grabScreenshot();
    } finally {
      setPreviewBusy(false);
    }
  };
  const toggleTheaterPlayer = () => {
    const next = !theaterPlayer;
    setTheaterPlayerMode(next);
    if (selected?.id) void saveViewerPrefs(selected.id, { theaterPlayer: next });
  };

  const orderedMonitors = useMemo(() => sortMonitorsByPhysical(monitors), [monitors]);
  const previewMonitors = previewCache?.metadata?.monitors ?? [];
  const selectedMonitor = orderedMonitors.find((item) => item.id === monitor);
  const virtual = monitors.reduce(
    (acc, item) => ({
      minX: Math.min(acc.minX, item.x),
      minY: Math.min(acc.minY, item.y),
      maxX: Math.max(acc.maxX, item.x + item.width),
      maxY: Math.max(acc.maxY, item.y + item.height),
    }),
    { minX: 0, minY: 0, maxX: 1, maxY: 1 },
  );
  const cropStyle =
    selectedMonitor && monitor !== "all"
      ? {
          width: `${((virtual.maxX - virtual.minX) / selectedMonitor.width) * 100}%`,
          height: `${((virtual.maxY - virtual.minY) / selectedMonitor.height) * 100}%`,
          transform: `translate(${(-selectedMonitor.x / (virtual.maxX - virtual.minX)) * 100}%, ${(-selectedMonitor.y / (virtual.maxY - virtual.minY)) * 100}%)`,
          transformOrigin: "top left",
        }
      : undefined;

  const previewEntries = (previewMonitors.length > 0 ? previewMonitors : orderedMonitors).map((item, index) => ({
    item,
    file: "file" in item ? (item as MonitorLayout).file : previewCache?.files[index],
  }));
  const liveMonitorIds = new Set(monitors.map((row) => row.id));
  const matchedPreviewEntries = previewEntries.filter((entry) => liveMonitorIds.has(entry.item.id));
  const previewTiles = matchedPreviewEntries.length > 0 ? matchedPreviewEntries : previewEntries;

  const popoutHref = selected ? withHostParam("/desktop", selected.id, { popout: "1" }) : "/desktop?popout=1";
  const sideBySide = layout === "side" && monitor === "all" && monitors.length > 1;
  const nativeTiles = layout === "native" && monitor === "all" && monitors.length > 1 && engine === "webrtc";
  const monitorBoxes = orderedMonitors;
  const canDisconnect = Boolean(sessionId) || connecting || status === "Live" || status === "Stalled";
  const frozen = status === "Disconnected";
  const live = status === "Live";
  const selectedMonitorIndex = monitor === "all" ? null : captureIndexOf(monitor);
  const holdVisibleFrame = () => {
    const source = canvasRef.current;
    const hold = holdFrameRef.current;
    if (!source || !hold) return;
    if (holdLastDecodedFrame(source, hold)) {
      holdUntilFrameRef.current = true;
      hold.style.display = "block";
    }
  };
  const releaseHeldFrame = () => {
    holdUntilFrameRef.current = false;
    if (holdFrameRef.current) holdFrameRef.current.style.display = "none";
  };
  const requestZoomKeyframe = (monitorIndex?: number | null) => {
    const target = monitorIndex == null && monitors.length === 1 ? 0 : monitorIndex;
    if (target == null || target < 0) return;
    const monitorIndexToSend = target;
    zoomKeyAtRef.current = Date.now();
    if (zoomEncodeTimer.current != null) window.clearTimeout(zoomEncodeTimer.current);
    zoomEncodeTimer.current = window.setTimeout(() => {
      zoomEncodeTimer.current = null;
      webrtcRef.current?.send({ type: "keyframe", monitorIndex: monitorIndexToSend, reason: "zoom" });
    }, ZOOM_ENCODE_DEBOUNCE_MS);
  };
  const notifyWheelZoom = useCallback(() => {
    webrtcRef.current?.suppressZoomModifierKeys(remoteKeysForZoomModifier(zoomWheelModifier));
  }, [zoomWheelModifier]);

  const showSideBySideZoomTarget = () => {
    if (monitor !== "all" || orderedMonitors.length < 2) return "";
    const pinned = (outlineMonitor != null ? captureMonitors()[outlineMonitor] : undefined) ?? orderedMonitors[0];
    return pinned?.id ?? "";
  };
  const zoomTargetTileId = () => {
    if (monitor !== "all" || orderedMonitors.length < 2) return "";
    const hovered = hoverIndexRef.current != null ? captureMonitors()[hoverIndexRef.current] : undefined;
    if (hovered?.id) return hovered.id;
    return showSideBySideZoomTarget();
  };
  const bumpViewerZoom = (direction: 1 | -1) => {
    holdVisibleFrame();
    const tileId = zoomTargetTileId();
    if (tileId) {
      setTileZoom((prev) => {
        const next = clampZoom((prev[tileId] ?? 1) + direction * 0.25);
        tileZoomRef.current[tileId] = next;
        setViewZoomed(next > 1 || Object.entries(tileZoomRef.current).some(([id, value]) => id !== tileId && value > 1));
        return { ...prev, [tileId]: next };
      });
      requestZoomKeyframe(captureIndexOf(tileId));
      return;
    }
    setViewerZoom((prev) => clampZoom(prev + direction * 0.25));
    requestZoomKeyframe(selectedMonitorIndex);
  };
  const resetViewerZoomTarget = () => {
    holdVisibleFrame();
    const tileId = zoomTargetTileId();
    if (tileId) {
      tileZoomRef.current[tileId] = 1;
      setTileZoom((prev) => ({ ...prev, [tileId]: 1 }));
      setViewZoomed(Object.values(tileZoomRef.current).some((value) => value > 1));
      requestZoomKeyframe(captureIndexOf(tileId));
      return;
    }
    setViewerZoom(1);
    setViewZoomed(false);
    requestZoomKeyframe(selectedMonitorIndex);
  };
  const bumpViewerZoomRef = useRef(bumpViewerZoom);
  const resetViewerZoomRef = useRef(resetViewerZoomTarget);
  bumpViewerZoomRef.current = bumpViewerZoom;
  resetViewerZoomRef.current = resetViewerZoomTarget;
  useEffect(() => {
    const onZoomKey = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target) || isConsoleInputTarget(event.target) || isConsoleInputTarget(document.activeElement)) return;
      if (zoomCaptureRef.current) {
        const captured = bindingFromKeyboard(event);
        if (!captured) return;
        event.preventDefault();
        event.stopPropagation();
        const action = zoomCaptureRef.current;
        const next = { ...zoomBindingsRef.current, [action]: captured };
        setZoomBindings(next);
        writeZoomBindings(next);
        setZoomCapture(null);
        return;
      }
      const action = zoomActionForKeyboard(event, zoomBindingsRef.current, !viewOnlyRef.current) ?? viewerZoomShortcut(event, !viewOnlyRef.current);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (action === "in") bumpViewerZoomRef.current(1);
      else if (action === "out") bumpViewerZoomRef.current(-1);
      else if (action === "mode") setZoomMode((prev) => !prev);
      else resetViewerZoomRef.current();
    };
    const onZoomMouse = (event: MouseEvent) => {
      if (event.button === 3 || event.button === 4) {
        if (zoomCaptureRef.current || zoomBindingUsesMouseButton(zoomBindingsRef.current, event.button)) {
          event.preventDefault();
        }
      }
      if (event.type === "auxclick") return;
      if (zoomCaptureRef.current) {
        event.preventDefault();
        event.stopPropagation();
        const action = zoomCaptureRef.current;
        const next = { ...zoomBindingsRef.current, [action]: bindingFromMouse(event) };
        setZoomBindings(next);
        writeZoomBindings(next);
        setZoomCapture(null);
        return;
      }
      const action = zoomActionForMouse(event, zoomBindingsRef.current, !viewOnlyRef.current);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (action === "in") bumpViewerZoomRef.current(1);
      else if (action === "out") bumpViewerZoomRef.current(-1);
      else if (action === "mode") setZoomMode((prev) => !prev);
      else resetViewerZoomRef.current();
    };
    window.addEventListener("keydown", onZoomKey, true);
    window.addEventListener("mousedown", onZoomMouse, true);
    window.addEventListener("auxclick", onZoomMouse, true);
    return () => {
      window.removeEventListener("keydown", onZoomKey, true);
      window.removeEventListener("mousedown", onZoomMouse, true);
      window.removeEventListener("auxclick", onZoomMouse, true);
    };
  }, []);
  const monitorButtonLabel = (item: MonitorBounds, index: number) =>
    formatMonitorDisplayName({
      index,
      vendor: item.adapterVendor,
      internal: item.internal,
      primary: item.primary,
    });
  const resolvedPriority = resolvePriorityMonitor({
    enabled: featureFlags().viewerPriority,
    mode: priorityMode,
    hostIndex: hostActiveMonitor,
    followIndex,
    pinIndex,
  });
  const outlineMonitor = resolvedPriority.display;

  useEffect(() => {
    if (!featureFlags().viewerPriority || priorityMode !== "follow") return;
    const tick = () => {
      const view = followViewKind({ monitor, layout, zoomed: viewZoomed });
      let visibleAreas: Array<{ index: number; visible: number }> | undefined;
      if ((view === "native" || view === "zoomed") && stageRef.current) {
        const stage = stageRef.current.getBoundingClientRect();
        visibleAreas = [];
        stageRef.current.querySelectorAll<HTMLElement>("[data-priority-tile]").forEach((node) => {
          const index = Number(node.dataset.priorityTile);
          if (!Number.isFinite(index)) return;
          visibleAreas?.push({ index, visible: rectVisibleArea(node.getBoundingClientRect(), stage) });
        });
      }
      if (view === "side") {
        dwellRef.current = dwellHover(dwellRef.current, hoverIndexRef.current, Date.now());
      }
      const next = chooseFollowIndex({
        view,
        selectedIndex: selectedMonitorIndex,
        visibleAreas,
        dwell: dwellRef.current,
        fallback: followIndex ?? hostActiveMonitor,
      });
      if (next != null) setFollowIndex(next);
    };
    tick();
    const id = window.setInterval(tick, 250);
    return () => window.clearInterval(id);
  }, [priorityMode, monitor, layout, monitors, viewZoomed, followIndex, hostActiveMonitor, selectedMonitorIndex]);

  useEffect(() => {
    const onResize = () => {
      setViewportHeight(window.innerHeight);
      holdVisibleFrame();
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    holdVisibleFrame();
  }, [mixerOpen, wideViewport]);

  const measureStageTop = useCallback(() => {
    const node = stageRef.current;
    if (!node || node.getClientRects().length === 0) return;
    setStageTop(Math.round(node.getBoundingClientRect().top + scrollOffsetAbove(node)));
  }, []);

  useLayoutEffect(() => {
    if (!mobile) measureStageTop();
  });

  useEffect(() => {
    window.addEventListener("resize", measureStageTop);
    return () => window.removeEventListener("resize", measureStageTop);
  }, [measureStageTop]);

  useEffect(() => {
    const node = topBarRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measureStageTop());
    observer.observe(node);
    return () => observer.disconnect();
  }, [mobile, measureStageTop]);

  useEffect(() => {
    const node = pageRef.current;
    const measure = () => {
      const style = node ? getComputedStyle(node) : null;
      const pad = style ? (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0) : 0;
      if (node && node.getClientRects().length === 0) return;
      const width = (node?.clientWidth || window.innerWidth) - pad;
      if (width < 160) return;
      setStageBox({ width, height: window.innerHeight });
    };
    const measureSoon = () => {
      measure();
      measureStageTop();
      window.requestAnimationFrame(measure);
    };
    measureSoon();
    const observer = typeof ResizeObserver === "undefined" || !node ? null : new ResizeObserver(measureSoon);
    if (node && observer) observer.observe(node);
    window.addEventListener("resize", measureSoon);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measureSoon);
    };
  }, [mixerOpen, wideViewport, onDesktopRoute, monitor, layout, theaterLayout, theaterPlayer]);

  useEffect(() => {
    const load = () => setStageHeightPref(readStageHeightForViewport(window.innerWidth, window.innerHeight));
    load();
    window.addEventListener("resize", load);
    return () => window.removeEventListener("resize", load);
  }, []);

  useEffect(() => {
    const node = remoteBarRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const measure = () => setRemoteBarHeight(Math.max(28, Math.round(node.getBoundingClientRect().height)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [mobile, theaterLayout]);

  useEffect(() => {
    const node = theaterStageHostRef.current;
    if (!node || !theaterLayout || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      if (node.getClientRects().length === 0) return;
      const rect = node.getBoundingClientRect();
      setTheaterBox({ width: Math.round(rect.width), height: Math.round(rect.height) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [theaterLayout, onDesktopRoute, remoteBarHeight, stageTop]);

  useEffect(() => {
    const next = viewerProblemPills({
      encodePath: liveStats?.encodePath,
      monitorPaths: liveStats?.monitorPaths,
      slowBy: liveStats?.slowBy,
      decodeErrors: liveStats?.decodeErrors,
      gap: liveStats?.gap,
      lagMs: liveStats?.lagMs,
      rttMs: selected?.status?.latencyMs ?? 0,
      networkRttMs: selected?.status?.latencyMs ?? 0,
      streamRttMs: liveStats?.rttMs ?? 0,
    });
    const held = holdProblemPills(problemPills, next, problemClearRef.current, Date.now());
    problemClearRef.current = held.clearedAt;
    const same = held.pills.length === problemPills.length && held.pills.every((pill, index) => pill.id === problemPills[index]?.id && pill.label === problemPills[index]?.label);
    if (!same) setProblemPills(held.pills);
    const timer = window.setTimeout(() => {
      const later = holdProblemPills(held.pills, next, problemClearRef.current, Date.now());
      problemClearRef.current = later.clearedAt;
      setProblemPills(later.pills);
    }, PROBLEM_PILL_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [liveStats, selected?.status?.latencyMs]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onFrame = () => {
      releaseHeldFrame();
      if (canvas.width > 1 && canvas.height > 1) setVideoSize({ width: canvas.width, height: canvas.height });
    };
    const syncSize = () => {
      if (!live && !hasFrame) return;
      if (canvas.width > 1 && canvas.height > 1) {
        setVideoSize((prev) => (prev.width === canvas.width && prev.height === canvas.height ? prev : { width: canvas.width, height: canvas.height }));
      }
    };
    syncSize();
    canvas.addEventListener("dhd-frame", onFrame);
    canvas.addEventListener("dhd-frame", syncSize);
    const timer = window.setInterval(syncSize, 400);
    return () => {
      canvas.removeEventListener("dhd-frame", onFrame);
      canvas.removeEventListener("dhd-frame", syncSize);
      window.clearInterval(timer);
    };
  }, [engine, live, hasFrame]);

  useEffect(() => {
    if (status !== "Live") return;
    const priorityId = resolvedPriority.send == null ? undefined : captureMonitors()[resolvedPriority.send]?.id;
    webrtcRef.current?.send({ type: "priority", priorityMonitor: resolvedPriority.send, priorityMode, monitor: priorityId });
  }, [status, resolvedPriority.send]);

  const catchingUp = Boolean(
    liveStats &&
      decodeCatchingUp({
        received: liveStats.received,
        decoded: liveStats.decoded,
        decodeQueueSize: liveStats.decodeQueueSize,
        lagMs: liveStats.lagMs,
        catchingUp: liveStats.catchingUp,
        fps: liveStats.fps,
      }),
  );
  const showPreview = preview && !live && status !== "Stalled" && !(status === "Disconnected" && hasFrame);
  const showSideBySide = sideBySideLayoutVisible({ sideBySide, status, hasFrame });
  const showNativeTiles = nativeTiles && (live || status === "Stalled" || status === "Connecting" || connecting || (status === "Disconnected" && hasFrame));
  const hideNativeCanvas = nativeCanvasHidden({ sideBySide: sideBySide || nativeTiles, showPreview });

  const singleStageView = !mobile && (monitor !== "all" || orderedMonitors.length <= 1);
  const previewOnlyAspect = !live && monitors.length === 0 && previewTiles.length > 0 ? combinedMonitorAspect(previewTiles.map((entry) => entry.item)) : null;
  const stageAspect = previewOnlyAspect ?? (singleStageView
    ? (videoSize.width || selectedMonitor?.width || orderedMonitors[0]?.width || 16) / (videoSize.height || selectedMonitor?.height || orderedMonitors[0]?.height || 9)
    : combinedMonitorAspect(orderedMonitors) || 16 / 9);
  const stageFit = playerFitSize({ containerWidth: stageBox.width || 1280, availableHeight: playerAvailableHeight, aspect: stageAspect });
  const playerMaxWidth = stageBox.width || stageFit.width;
  const stageSize = theaterLayout
    ? stageFit
    : theaterPlayer
      ? stageFit
      : resizedPlayerSize({ fit: stageFit, aspect: stageAspect, requestedWidth: singleStageView ? playerWidthPref : dualWidthPref, maxWidth: playerMaxWidth });
  const maxStageHeight = Math.max(
    STAGE_HEIGHT_MIN_PX,
    viewportHeight - stageTop - remoteBarHeight - (theaterLayout ? THEATER_VIEWPORT_BOTTOM_INSET_PX : clampBottomMargin(bottomMargin)) - 12,
  );
  const theaterContentWidth = Math.max(1, theaterBox.width || stageBox.width || stageFit.width);
  const theaterMaxHeight = Math.max(STAGE_HEIGHT_MIN_PX, maxStageHeight);
  const stageOuterHeightNormal =
    stageHeightPref > 0 ? clampStageHeightPx(stageHeightPref, STAGE_HEIGHT_MIN_PX, maxStageHeight) : stageSize.height;
  const stageOuterWidthNormal =
    stageHeightPref > 0 && !(singleStageView ? playerWidthPref : dualWidthPref)
      ? playerFitSize({ containerWidth: stageBox.width || 1280, availableHeight: stageOuterHeightNormal, aspect: stageAspect }).width
      : stageSize.width;
  const monitorDims = orderedMonitors.map((item) => ({ width: item.width, height: item.height }));
  const theaterDual = theaterLayout && showSideBySide && orderedMonitors.length >= 2;
  const dualRow =
    showSideBySide && orderedMonitors.length >= 2
      ? theaterDual
        ? sideBySideTheaterRowLayout({ boxWidth: theaterContentWidth, monitors: monitorDims, splitRatio })
        : sideBySideRowLayout({
            boxWidth: Math.max(1, stageBox.width || stageOuterWidthNormal),
            boxHeight: stageHeightPref > 0 ? stageOuterHeightNormal : playerAvailableHeight,
            monitors: monitorDims,
            splitRatio,
          })
      : null;
  const contentFrame = theaterLayout
    ? dualRow
      ? { width: dualRow.rowWidth, height: dualRow.rowHeight }
      : fitAspectInBox(theaterContentWidth, theaterMaxHeight, stageAspect)
    : dualRow
      ? { width: dualRow.rowWidth, height: dualRow.rowHeight }
      : fitAspectInBox(stageOuterWidthNormal, stageOuterHeightNormal, stageAspect);
  const stageOuterHeight = theaterLayout ? contentFrame.height : stageHeightPref > 0 ? stageOuterHeightNormal : contentFrame.height;
  const stageOuterWidth = theaterLayout
    ? theaterContentWidth
    : dualRow
      ? Math.max(1, stageBox.width || contentFrame.width)
      : stageHeightPref > 0
        ? stageOuterWidthNormal
        : contentFrame.width;
  const playerCustomized = (singleStageView ? playerWidthPref : dualWidthPref) > 0;

  const startPlayerResize = (event: PointerEvent<HTMLButtonElement>) => {
    const stage = stageRef.current;
    if (!stage || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    const startWidth = stage.getBoundingClientRect().width;
    if (theaterPlayer) {
      const width = Math.round(startWidth);
      if (singleStageView) setPlayerWidthPref(width);
      else setDualWidthPref(width);
      setTheaterPlayerMode(false);
      if (selected?.id) void saveViewerPrefs(selected.id, { theaterPlayer: false, ...(singleStageView ? { playerWidth: width } : { dualWidth: width }) });
    }
    playerDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      lastX: event.clientX,
      startWidth,
      fit: stageFit,
      maxWidth: playerMaxWidth,
      aspect: stageAspect,
      dual: !singleStageView,
      frame: 0,
    };
    stage.classList.add("is-resizing");
  };
  const movePlayerResize = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = playerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag.lastX = event.clientX;
    if (drag.frame) return;
    drag.frame = window.requestAnimationFrame(() => {
      drag.frame = 0;
      const stage = stageRef.current;
      if (!stage) return;
      const size = playerSizeAtWidth({ width: drag.startWidth + drag.lastX - drag.startX, fit: drag.fit, aspect: drag.aspect, maxWidth: drag.maxWidth });
      stage.style.width = `${size.width}px`;
      stage.style.height = `${size.height}px`;
    });
  };
  const endPlayerResize = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = playerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    playerDragRef.current = null;
    if (drag.frame) window.cancelAnimationFrame(drag.frame);
    stageRef.current?.classList.remove("is-resizing");
    if (drag.lastX === drag.startX) return;
    const size = playerSizeAtWidth({ width: drag.startWidth + drag.lastX - drag.startX, fit: drag.fit, aspect: drag.aspect, maxWidth: drag.maxWidth });
    const width = usablePlayerWidthPref(size.width);
    if (!width) return;
    if (drag.dual) setDualWidthPref(width);
    else setPlayerWidthPref(width);
    if (selected?.id) void saveViewerPrefs(selected.id, drag.dual ? { dualWidth: width } : { playerWidth: width });
  };
  const resetPlayerSize = () => {
    if (singleStageView) setPlayerWidthPref(0);
    else setDualWidthPref(0);
    if (selected?.id) void saveViewerPrefs(selected.id, singleStageView ? { playerWidth: 0 } : { dualWidth: 0 });
  };

  const startStageHeightResize = (event: PointerEvent<HTMLButtonElement>) => {
    if (theaterLayout || mobile) return;
    const stage = stageRef.current;
    if (!stage || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    stageHeightDragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      lastY: event.clientY,
      startHeight: stage.getBoundingClientRect().height,
      maxHeight: maxStageHeight,
      frame: 0,
    };
    stage.classList.add("is-resizing");
  };
  const moveStageHeightResize = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = stageHeightDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag.lastY = event.clientY;
    if (drag.frame) return;
    drag.frame = window.requestAnimationFrame(() => {
      drag.frame = 0;
      const stage = stageRef.current;
      if (!stage) return;
      const height = clampStageHeightPx(drag.startHeight + drag.lastY - drag.startY, STAGE_HEIGHT_MIN_PX, drag.maxHeight);
      stage.style.height = `${height}px`;
    });
  };
  const endStageHeightResize = (event: PointerEvent<HTMLButtonElement>) => {
    const drag = stageHeightDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    stageHeightDragRef.current = null;
    if (drag.frame) window.cancelAnimationFrame(drag.frame);
    stageRef.current?.classList.remove("is-resizing");
    if (drag.lastY === drag.startY) return;
    const height = clampStageHeightPx(drag.startHeight + drag.lastY - drag.startY, STAGE_HEIGHT_MIN_PX, drag.maxHeight);
    if (!height) return;
    setStageHeightPref(height);
    writeStageHeightForViewport(window.innerWidth, window.innerHeight, height);
  };
  const resetStageHeight = () => {
    setStageHeightPref(0);
    writeStageHeightForViewport(window.innerWidth, window.innerHeight, 0);
    if (stageRef.current) stageRef.current.style.height = "";
  };

  const stagePanelStyle = !mobile
    ? theaterLayout
      ? { width: "100%", height: stageOuterHeight, marginLeft: "auto", marginRight: "auto" }
      : { width: stageOuterWidth, height: stageOuterHeight, marginLeft: "auto", marginRight: "auto" }
    : undefined;

  return (
    <div ref={pageRef} className={`desktop-page flex flex-col ${mobile ? "h-full min-h-0 gap-2" : `${theaterLayout ? "gap-0" : "gap-2"} desktop-page-scroll rd-player-first fit-width ${popout || theaterMode || theaterLayout ? "h-full" : ""} ${theaterMode ? "rd-theater" : ""} ${theaterLayout ? "rd-theater-layout" : ""}`} ${mixerOpen && wideViewport && !mobile ? "rd-mixer-docked" : ""}`}>
      {theaterMode || mobile || !popout ? null : (
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Remote Desktop</h1>
          <p className="text-sm text-[var(--muted)]">
            WebRTC is the default engine for smooth video and audio. VNC stays available as a lightweight fallback.
          </p>
        </div>
      </div>
      )}
      {engine === "vnc" && tools && !tools.ready ? <div className="panel p-3 text-sm text-[var(--warn)]">{tools.hint}</div> : null}
      {vncSingleMonitorNote(engine, monitor, monitors.length) ? (
        <div className="panel p-3 text-sm text-[var(--muted)]">{vncSingleMonitorNote(engine, monitor, monitors.length)}</div>
      ) : null}
      {engine === "webrtc" && webrtcTools && !webrtcTools.ready ? (
        <div className="panel p-3 text-sm text-[var(--warn)]">{webrtcTools.hint}</div>
      ) : null}
      {replacedByViewer ? (
        <div className="panel p-3 text-sm">{VIEWER_REPLACED_MESSAGE}. Connect again to take control back.</div>
      ) : null}
      {sessionError ? (
        <div className="rd-error flex flex-wrap items-center justify-between gap-2 text-sm">
          <span>Remote Desktop error: {sessionError}. The PC stays online if SSH is still reachable.</span>
          <div className="flex gap-2">
            <button className="btn text-xs" onClick={() => void connect()}>
              Retry
            </button>
            {engine === "webrtc" ? (
              <button className="btn text-xs" onClick={() => void connect("vnc")}>
                Fall back to VNC
              </button>
            ) : (
              <button className="btn text-xs" onClick={() => void connect("webrtc")}>
                Try WebRTC
              </button>
            )}
          </div>
        </div>
      ) : null}
      {mobile && (landscapeTheater || landscapeUi) ? (
        <div
          className={`mobile-landscape-pill ${landscapePillDimmed ? "is-dimmed" : ""}`}
          onClick={() => setLandscapePillDimmed(false)}
        >
          {audioSuspended ? (
            <button
              className="btn"
              onClick={() => {
                unlockDesktopAudio();
                setAudioSuspended(shouldShowUnmutePrompt(desktopAudioState()));
              }}
            >
              Unmute
            </button>
          ) : (
            <button
              className="btn"
              onClick={() => {
                setDesktopAudioOn(localMuted);
              }}
            >
              {localMuted ? "Desktop audio off" : "Desktop audio on"}
            </button>
          )}
          <button className="btn" onClick={() => setMixerOpen(true)}>
            Audio
          </button>
          <button className="btn" onClick={() => setControlsOpen(true)}>
            Controls
          </button>
          <button className="btn" onClick={() => onToggleLandscapeUi?.()}>
            {landscapeUi ? "Hide UI" : "Show UI"}
          </button>
        </div>
      ) : null}
      {mobile ? (
        <div className="mobile-rd-bar mobile-rd-icon-bar">
          <button className="btn btn-accent" onClick={() => void connect()} disabled={!selected || connecting} aria-label="Connect" title="Connect">
            ●
          </button>
          <button className="btn" onClick={() => void disconnect()} disabled={!canDisconnect} aria-label="Disconnect" title="Disconnect">
            ■
          </button>
          <button className="btn" onClick={() => setControlsOpen(true)} aria-label="Controls" title="Controls">
            ☰
          </button>
        </div>
      ) : null}
      {mobile && (live || status === "Stalled") ? (
        <div className="rd-status-row">
          <span className={`status-pill ${catchingUp ? "status-pill-catching" : "status-pill-live"}`}>
            {liveViewerStatusLabel({
              live,
              catchingUp,
              engine,
              transport,
              status,
              showPreview,
              replacedByViewer,
              replacedMessage: VIEWER_REPLACED_MESSAGE,
            })}
          </span>
          {liveStats ? <span className={`status-pill ${catchingUp ? "status-pill-catching" : "status-pill-live"}`}>{formatLiveStats(liveStats.fps, liveStats.mbps, liveStats.codec ?? "JPEG", liveStats)}</span> : null}
          {problemPills.map((pill) => (
            <span key={pill.id} className="status-pill status-pill-problem" title={pill.title}>{pill.label}</span>
          ))}
          {streamerNeedsUpdate(labStreamerHash, liveStats?.streamerHash) ? <span className="text-xs text-[var(--muted)]">{STREAMER_UPDATE_NOTICE}</span> : null}
        </div>
      ) : null}
      {mobile ? (
        <div className="mobile-monitor-row">
          <div className="mobile-monitor-pill" role="group" aria-label="Monitor">
            {monitorBoxes.map((item, index) => (
              <button
                key={item.id}
                className={monitor === item.id ? "is-active" : ""}
                onClick={() => setMonitor(item.id)}
              >
                {index + 1}
              </button>
            ))}
            <button className={monitor === "all" ? "is-active" : ""} onClick={() => setMonitor("all")}>
              All
            </button>
          </div>
          {featureFlags().viewerPriority ? (
            <div className="inline-flex overflow-hidden rounded-lg border border-[var(--line)]" role="group" aria-label="Priority monitor">
              {(["auto", "follow", "pin"] as PriorityMode[]).map((mode) => (
                <button
                  key={mode}
                  className={`px-2 py-1 text-[10px] ${priorityMode === mode ? "bg-[#1b2733] text-white" : "text-[var(--muted)]"}`}
                  onClick={() => setPriorityMode(mode)}
                >
                  {priorityModeLabel(mode)}
                </button>
              ))}
            </div>
          ) : null}
          <button className="btn mobile-audio-pill" onClick={() => setMixerOpen(true)}>
            Audio
          </button>
          <button
            className={`btn mobile-viewonly-pill ${viewOnly ? "btn-accent" : ""}`}
            aria-pressed={viewOnly}
            onClick={() => setViewOnly((prev) => !prev)}
          >
            {viewOnly ? "View-Only" : "Control"}
          </button>
        </div>
      ) : (
      <div ref={topBarRef} className="rd-top-bar desktop-toolbar flex flex-wrap items-center gap-1.5">
        {canDisconnect ? (
          <RdChip icon="power" label="Disconnect" onClick={() => void disconnect()} />
        ) : (
          <RdChip icon="power" label="Connect" accent disabled={!selected || connecting} onClick={() => void connect()} />
        )}
        <RdChip
          icon="refresh"
          label="Refresh"
          title="Refresh displays"
          disabled={!canRefreshDisplays({ online: Boolean(selected?.status?.online), live, connecting }) || detecting}
          onClick={() => void detectMonitors()}
        />
        <RdChip
          icon="zoomMode"
          label="Zoom mode"
          pressed={zoomMode}
          title={`On: plain wheel zooms the player. Off: the wheel scrolls the page. ${zoomWheelModifierLabel(zoomWheelModifier)}+wheel also zooms when not in view-only.`}
          onClick={() => setZoomMode((prev) => !prev)}
        />
        <RdChip
          icon="fit"
          label="Theater"
          pressed={theaterPlayer}
          title={theaterPlayer ? "Theater on: sidebar hidden, the player fills the content area. Click to restore your size and the sidebar." : "Theater: hide the sidebar and fill the content area above the bottom margin"}
          onClick={toggleTheaterPlayer}
        />
        <RdChip
          icon="fullscreen"
          label="Fullscreen"
          onClick={() => {
            const node = stageRef.current;
            if (!node) return;
            if (document.fullscreenElement) void document.exitFullscreen();
            else void node.requestFullscreen();
          }}
        />
        <label className="rd-chip rd-chip-field">
          <RdIcon name="fps" />
          <span>FPS</span>
          <select className="input" value={fps} onChange={(e) => setFps(Number(e.target.value) === 60 ? 60 : 30)} aria-label="FPS">
            <option value={30}>30</option>
            <option value={60}>60</option>
          </select>
        </label>
        {monitorBoxes.length === 1 ? (
          <span className="rd-chip rd-chip-static" title={`${monitorButtonLabel(monitorBoxes[0], 0)} · ${monitorBoxes[0].width}×${monitorBoxes[0].height}`}>
            <RdIcon name="display" />
            <span>{monitorButtonLabel(monitorBoxes[0], 0)}</span>
          </span>
        ) : monitorBoxes.length > 1 ? (
          <label className="rd-chip rd-chip-field rd-chip-display" title="Choose a display or Side-by-side">
            <RdIcon name="display" />
            <select
              className="input"
              aria-label="Display"
              value={displayDropdownValue(monitor, layout)}
              onChange={(event) => {
                const next = applyDisplayChoice(event.target.value);
                if (next.layout) setLayout(next.layout);
                setMonitor(next.monitor);
              }}
            >
              {monitorBoxes.map((item, index) => (
                <option key={item.id} value={item.id}>
                  {monitorButtonLabel(item, index)}
                </option>
              ))}
              <option value="side">Side-by-side</option>
              <option value="native">Native layout</option>
            </select>
          </label>
        ) : null}
        {monitors.length === 0 ? (
          <span className="text-xs text-[var(--muted)]">
            {detecting
              ? "Detecting displays…"
              : monitorPickerVisible({ online: Boolean(selected?.status?.online), live, connecting, monitorCount: monitors.length })
                ? "Detecting displays…"
                : "Displays load when the PC is online"}
          </span>
        ) : null}
        <RdChip icon="mixer" label="Audio Mixer" onClick={() => setMixerOpen(true)} />
        <div ref={moreRef} className="rd-more">
          <RdChip
            icon="more"
            label="More"
            pressed={moreOpen}
            title="Pop out, priority, zoom reset, engine, preview and bottom margin"
            onClick={() => {
              if (!moreOpen) setMoreAlignRight((moreRef.current?.getBoundingClientRect().left ?? 0) > window.innerWidth / 2);
              setMoreOpen((prev) => !prev);
            }}
          />
          {moreOpen ? (
            <div className={`rd-more-menu ${moreAlignRight ? "" : "is-left"}`} role="group" aria-label="More controls">
              <div className="rd-more-section">
                <div className="rd-more-title">Viewer</div>
                <div className="rd-more-row">
                  {!popout ? (
                    <a className="btn" href={popoutHref} target="_blank" rel="noreferrer">
                      Pop out
                    </a>
                  ) : null}
                  {featureFlags().pipVideo ? (
                    <button className="btn" type="button" onClick={() => void webrtcRef.current?.requestPictureInPicture()}>
                      Pop-out (PiP)
                    </button>
                  ) : null}
                  <button className="btn" type="button" onClick={() => void loadPreview()} disabled={!selected || previewBusy}>
                    {previewBusy ? "Loading preview…" : "Preview"}
                  </button>
                  <button
                    className="btn"
                    type="button"
                    onClick={() => {
                      holdVisibleFrame();
                      setViewerZoom(1);
                      setTileZoom({});
                      tileZoomRef.current = {};
                      setViewZoomed(false);
                      requestZoomKeyframe(selectedMonitorIndex);
                    }}
                  >
                    Reset zoom
                  </button>
                </div>
              </div>
              <div className="rd-more-section">
                <div className="rd-more-title">Remote Desktop engine</div>
                <div className="engine-toggle" role="group" aria-label="Remote Desktop engine">
                  <button type="button" className={engine === "webrtc" ? "active" : ""} onClick={() => setEngine("webrtc")}>
                    WebRTC
                  </button>
                  <button type="button" className={engine === "vnc" ? "active" : ""} onClick={() => setEngine("vnc")}>
                    VNC
                  </button>
                </div>
              </div>
              {featureFlags().viewerPriority ? (
                <div className="rd-more-section">
                  <div className="rd-more-title">Priority: {priorityModeLabel(priorityMode)}</div>
                  <div className="rd-more-row" role="group" aria-label="Priority monitor">
                    {(["auto", "follow", "pin"] as PriorityMode[]).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        className={`btn ${priorityMode === mode ? "btn-accent" : ""}`}
                        aria-pressed={priorityMode === mode}
                        onClick={() => setPriorityMode(mode)}
                      >
                        {priorityModeLabel(mode)}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              <div className="rd-more-section">
                <div className="rd-more-title">Bottom margin</div>
                <div className="rd-more-row">
                  <label className="rd-more-field">
                    <input
                      className="input w-20"
                      type="number"
                      min={0}
                      max={BOTTOM_MARGIN_MAX_PX}
                      value={bottomMargin}
                      onChange={(event) => {
                        const next = clampBottomMargin(event.target.value);
                        setBottomMargin(next);
                        if (selected?.id) void saveViewerPrefs(selected.id, { bottomMargin: next, splitRatio, fitMode });
                      }}
                    />
                    <span>px</span>
                  </label>
                  <button
                    type="button"
                    className="btn text-xs"
                    onClick={() => {
                      setBottomMargin(BOTTOM_MARGIN_PRESET_PX);
                      if (selected?.id) void saveViewerPrefs(selected.id, { bottomMargin: BOTTOM_MARGIN_PRESET_PX, splitRatio, fitMode });
                    }}
                  >
                    2 in (190 px)
                  </button>
                </div>
              </div>
              <div className="rd-more-section">
                <div className="rd-more-title">Display</div>
                <div className="rd-more-row">
                  <button
                    type="button"
                    className={`btn ${advStatistics ? "btn-accent" : ""}`}
                    aria-pressed={advStatistics}
                    onClick={() => {
                      const next = !advStatistics;
                      setAdvStatistics(next);
                      writeAdvStatistics(next);
                    }}
                  >
                    Adv statistics
                  </button>
                </div>
                <div className="rd-more-row">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      webrtcRef.current?.send({ type: "reset-encoder-blacklist" });
                      if (selected?.id) void api(`/api/hosts/${selected.id}/encoder-blacklist/reset`, { method: "POST", body: "{}" });
                    }}
                  >
                    Reset encoder blacklist
                  </button>
                </div>
              </div>
              <div className="rd-more-section">
                <div className="rd-more-title">Zoom bindings</div>
                {(["in", "out", "reset", "mode"] as ZoomBindAction[]).map((action) => (
                  <div key={action} className="rd-more-row">
                    <button
                      type="button"
                      className={`btn ${zoomCapture === action ? "btn-accent" : ""}`}
                      onClick={() => setZoomCapture(action)}
                    >
                      {action === "in" ? "Zoom in" : action === "out" ? "Zoom out" : action === "mode" ? "Zoom mode" : "Zoom reset"}: {zoomCapture === action ? "Press a key or mouse button" : zoomBindingLabel(zoomBindings[action])}
                    </button>
                  </div>
                ))}
                <div className="rd-more-row">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      const next = { in: { ...DEFAULT_ZOOM_BINDINGS.in }, out: { ...DEFAULT_ZOOM_BINDINGS.out }, reset: DEFAULT_ZOOM_BINDINGS.reset ? { ...DEFAULT_ZOOM_BINDINGS.reset } : null, mode: null };
                      setZoomBindings(next);
                      writeZoomBindings(next);
                      setZoomCapture(null);
                    }}
                  >
                    Reset to default (Ctrl)
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>
      )}
      {mobile && controlsOpen ? portalMobileSheet(
        <div className="mobile-sheet" onClick={() => setControlsOpen(false)}>
          <div className="mobile-sheet-card grid gap-2" onClick={(event) => event.stopPropagation()}>
            <div className="mb-1 font-semibold">Controls</div>
            <div className="engine-toggle w-full" role="group" aria-label="Remote Desktop engine">
              <button className={`flex-1 ${engine === "webrtc" ? "active" : ""}`} onClick={() => setEngine("webrtc")}>
                WebRTC
              </button>
              <button className={`flex-1 ${engine === "vnc" ? "active" : ""}`} onClick={() => setEngine("vnc")}>
                VNC
              </button>
            </div>
            <button className="btn w-full" onClick={() => { setClipboardOpen((prev) => !prev); setControlsOpen(false); }}>
              Clipboard
            </button>
            <label className="flex items-center justify-between gap-2 text-sm">
              Quality
              <select
                className="input w-24"
                value={quality}
                onChange={(e) => {
                  qualityTouched.current = true;
                  setQuality(Number(e.target.value));
                }}
              >
                {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center justify-between gap-2 text-sm">
              FPS
              <select
                className="input w-24"
                value={fps}
                onChange={(e) => setFps(Number(e.target.value) === 60 ? 60 : 30)}
              >
                <option value={30}>30 FPS</option>
                <option value={60}>60 FPS</option>
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={viewOnly} onChange={(e) => setViewOnly(e.target.checked)} />
              View-Only
            </label>
            <button className="btn w-full" onClick={() => rfbRef.current?.sendCtrlAltDel()} disabled={viewOnly || status !== "Live"}>
              Ctrl+Alt+Del
            </button>
            <button
              className="btn w-full"
              onClick={() => {
                const node = stageRef.current;
                if (!node) return;
                if (document.fullscreenElement) void document.exitFullscreen();
                else void node.requestFullscreen();
              }}
            >
              Fullscreen
            </button>
            <button className="btn w-full" onClick={() => void detectMonitors()} disabled={!canRefreshDisplays({ online: Boolean(selected?.status?.online), live, connecting }) || detecting}>
              {detecting ? "Refreshing…" : "Refresh displays"}
            </button>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={clickToTrack} onChange={(e) => setClickToTrack(e.target.checked)} />
              Click to track
            </label>
            <button
              className="btn w-full"
              onClick={() => {
                const next = fitMode === "window" ? "width" : "window";
                setFitMode(next);
                if (selected?.id) void saveViewerPrefs(selected.id, { fitMode: next, splitRatio });
              }}
            >
              {fitMode === "window" ? "Fit to window" : "Fit to width"}
            </button>
            <button className="btn w-full" onClick={() => setControlsOpen(false)}>
              Close
            </button>
          </div>
        </div>
      ) : null}
      {clipboardOpen ? (
        <div className="clipboard-popover panel flex flex-wrap items-center gap-2 p-2">
          <input className="input max-w-md" value={clipboard} onChange={(e) => setClipboard(e.target.value)} placeholder="Clipboard" />
          <button className="btn text-xs" onClick={() => sendClipboard(clipboard)}>
            Send clipboard
          </button>
          <button
            className="btn text-xs"
            onClick={() => {
              void navigator.clipboard.readText().then((text) => {
                setClipboard(text);
                sendClipboard(text);
              });
            }}
          >
            Sync local clipboard
          </button>
        </div>
      ) : null}
      <div ref={theaterLayout && !mobile ? theaterStageHostRef : undefined} className={theaterLayout && !mobile ? "rd-theater-stage-host" : "flex w-full justify-center"}>
      <div
        ref={stageRef}
        className={`${mobile ? "panel" : ""} desktop-stage relative flex min-h-0 flex-col overflow-hidden ${theaterLayout && !mobile ? "rd-theater-stage" : ""} ${!mobile && !advStatistics ? "rd-overlay-adv-off" : ""} ${mobile ? "" : fitMode === "window" ? "desktop-stage-fit-window desktop-stage-fit-width" : "desktop-stage-fit-width"} ${!mobile && (monitor !== "all" || orderedMonitors.length <= 1) ? "desktop-stage-single" : ""} ${live ? "desktop-live" : "desktop-preview"}`}
        style={stagePanelStyle}
        onClick={() => {
          if (landscapeTheater) setLandscapePillDimmed((prev) => !prev);
        }}
      >
        <div className={`desktop-stage-letterbox absolute inset-0 flex ${theaterLayout ? "items-start justify-center rd-theater-letterbox" : "items-center justify-center"}`}>
          <div className="relative overflow-hidden" style={{ width: contentFrame.width, height: contentFrame.height }}>
        {showPreview ? (
          <div className="absolute inset-0 z-10 flex items-stretch overflow-hidden">
            {previewTiles.length > 0 ? (
              previewTiles.map(({ item, file }) => {
                const hidden = monitor !== "all" && previewTiles.some((row) => row.item.id === monitor) && item.id !== monitor;
                if (hidden) return null;
                return (
                  <div
                    key={item.id}
                    className="relative h-full min-w-0 overflow-hidden bg-[#10161f]"
                    style={{ flex: `${(item.width || 16) / (item.height || 9)} 1 0` }}
                  >
                    <div className="absolute left-2 top-2 z-10 rounded bg-black/60 px-2 py-0.5 text-[10px]">
                      Preview · Disconnected · {item.width}×{item.height}
                      {item.primary ? " · Primary" : ""}
                    </div>
                    {file && selected ? (
                      <img src={screenshotCacheUrl(selected.id, "latest", file)} alt={item.name} className="absolute inset-0 h-full w-full object-contain" />
                    ) : (
                      <div className="flex h-full items-center justify-center px-4 text-center text-sm text-[var(--muted)]">
                        No cached screenshot yet. Use Grab Screenshot.
                      </div>
                    )}
                  </div>
                );
              })
            ) : (
              <div className="relative h-full w-full overflow-hidden bg-[#10161f]">
                <div className="absolute left-2 top-2 z-10 rounded bg-black/60 px-2 py-0.5 text-[10px]">Preview · Disconnected</div>
                <div className="flex h-full items-center justify-center px-4 text-center text-sm text-[var(--muted)]">
                  No cached screenshot yet. Use Grab Screenshot.
                </div>
              </div>
            )}
          </div>
        ) : null}
        {showNativeTiles ? (
          <div className={`desktop-stage-surface absolute inset-0 z-10 overflow-hidden ${frozen ? "opacity-50" : ""}`}>
            {orderedMonitors.map((item) => {
              const width = Math.max(1, virtual.maxX - virtual.minX);
              const height = Math.max(1, virtual.maxY - virtual.minY);
              return (
                <div
                  key={item.id}
                  data-priority-tile={captureIndexOf(item.id)}
                  className={`desktop-stage-surface absolute overflow-hidden ${activeMonitorTileClass({ allView: monitor === "all", tileId: item.id, monitors: captureMonitors(), activeIndex: outlineMonitor })}`}
                  style={{
                    left: `${((item.x - virtual.minX) / width) * 100}%`,
                    top: `${((item.y - virtual.minY) / height) * 100}%`,
                    width: `${(item.width / width) * 100}%`,
                    height: `${(item.height / height) * 100}%`,
                  }}
                  onPointerEnter={() => {
                    hoverIndexRef.current = captureIndexOf(item.id);
                  }}
                  onPointerLeave={() => {
                    const tileIndex = captureIndexOf(item.id);
                    if (hoverIndexRef.current === tileIndex) hoverIndexRef.current = null;
                  }}
                  onPointerDown={() => {
                    const tileIndex = captureIndexOf(item.id);
                    if (priorityMode === "follow") {
                      dwellRef.current = dwellClick(dwellRef.current, tileIndex, Date.now());
                      setFollowIndex(tileIndex);
                    }
                  }}
                >
                  <div className="absolute left-2 top-2 z-10 rounded bg-black/60 px-2 py-0.5 text-[10px]">
                    {monitorButtonLabel(item, monitors.findIndex((row) => row.id === item.id))}
                    {problemPills.length > 0 ? <span className="desktop-monitor-tile-problem" title={problemPills.map((pill) => pill.title).join(" ")}>{problemPills[0]?.label}</span> : null}
                  </div>
                  {featureFlags().viewerPriority && outlineMonitor === captureIndexOf(item.id) ? (
                    <div className="absolute bottom-2 right-2 z-10 rounded bg-black/60 px-2 py-0.5 text-[10px] text-[#86efac]">priority</div>
                  ) : null}
                  {featureFlags().viewerPriority ? (
                    <button
                      type="button"
                      className="absolute bottom-2 left-2 z-10 rounded bg-black/60 px-2 py-0.5 text-[10px]"
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        setPriorityMode("pin");
                        pinMonitorIdRef.current = item.id;
                        setPinIndex(captureIndexOf(item.id));
                      }}
                    >
                      {priorityMode === "pin" && pinIndex === captureIndexOf(item.id) ? "Pinned" : "Pin"}
                    </button>
                  ) : null}
                  <ZoomViewport
                    wheelZoom={zoomMode}
                    wheelModifier={zoomWheelModifier}
                    onWheelZoom={notifyWheelZoom}
                    enabled={viewOnly}
                    className="h-full w-full"
                    zoomLevel={tileZoom[item.id] ?? 1}
                    onZoomChange={(zoom) => {
                      holdVisibleFrame();
                      tileZoomRef.current[item.id] = zoom;
                      setTileZoom((prev) => (prev[item.id] === zoom ? prev : { ...prev, [item.id]: zoom }));
                      setViewZoomed(Object.values(tileZoomRef.current).some((value) => value > 1));
                      requestZoomKeyframe(captureIndexOf(item.id));
                    }}
                  >
                    <MonitorTile source={screenRef} canvas={canvasRef} engine={engine} monitor={item} virtual={virtual} />
                  </ZoomViewport>
                </div>
              );
            })}
          </div>
        ) : null}
        {showSideBySide && dualRow ? (
          <div
            ref={splitBoxRef}
            className={`desktop-stage-surface desktop-sideby-side-surface absolute inset-0 z-10 flex overflow-hidden ${theaterLayout ? "rd-theater-sideby-side" : "bg-black"} ${frozen ? "opacity-50" : ""}`}
          >
            {orderedMonitors.map((item, index) => {
              const colWidth = index === 0 ? Math.round(contentFrame.width * splitRatio) : contentFrame.width - Math.round(contentFrame.width * splitRatio);
              const tile = dualRow.tiles[index] ?? dualRow.tiles[0] ?? { width: contentFrame.width, height: contentFrame.height };
              return (
              <div
                key={item.id}
                className={`desktop-sideby-side-col min-h-0 min-w-0 ${theaterLayout ? "rd-theater-sideby-side-col" : ""}`}
                style={{ width: colWidth, height: contentFrame.height }}
              >
                {index === 1 && orderedMonitors.length === 2 ? (
                  <div
                    className="side-split-wrap"
                    onMouseEnter={() => setSplitResetVisible(true)}
                    onMouseLeave={() => setSplitResetVisible(false)}
                  >
                    <button
                      type="button"
                      className="side-split-handle"
                      aria-label="Resize monitor split"
                      onPointerDown={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        splitDragRef.current = true;
                        event.currentTarget.setPointerCapture(event.pointerId);
                        if (splitHoldTimer.current != null) window.clearTimeout(splitHoldTimer.current);
                        splitHoldTimer.current = window.setTimeout(() => setSplitResetVisible(true), 450);
                      }}
                      onPointerMove={(event) => {
                        if (!splitDragRef.current || !splitBoxRef.current) return;
                        const rect = splitBoxRef.current.getBoundingClientRect();
                        setSplitRatio(clampSplitRatio((event.clientX - rect.left) / Math.max(1, rect.width)));
                      }}
                      onPointerUp={() => {
                        if (splitHoldTimer.current != null) window.clearTimeout(splitHoldTimer.current);
                        splitHoldTimer.current = null;
                        if (splitDragRef.current && selected?.id) {
                          void saveViewerPrefs(selected.id, { splitRatio, fitMode });
                        }
                        splitDragRef.current = false;
                      }}
                      onPointerCancel={() => {
                        if (splitHoldTimer.current != null) window.clearTimeout(splitHoldTimer.current);
                        splitHoldTimer.current = null;
                        if (splitDragRef.current && selected?.id) {
                          void saveViewerPrefs(selected.id, { splitRatio, fitMode });
                        }
                        splitDragRef.current = false;
                      }}
                      onLostPointerCapture={() => {
                        if (splitHoldTimer.current != null) window.clearTimeout(splitHoldTimer.current);
                        splitHoldTimer.current = null;
                        if (splitDragRef.current && selected?.id) {
                          void saveViewerPrefs(selected.id, { splitRatio, fitMode });
                        }
                        splitDragRef.current = false;
                      }}
                      onDoubleClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        const next = swapSplitRatio(splitRatio);
                        setSplitRatio(next);
                        if (selected?.id) void saveViewerPrefs(selected.id, { splitRatio: next, fitMode });
                      }}
                    />
                    {splitResetVisible ? (
                      <button
                        type="button"
                        className="side-split-reset"
                        aria-label="Reset split to 50/50"
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          setSplitRatio(SPLIT_DEFAULT);
                          setSplitResetVisible(false);
                          if (selected?.id) void saveViewerPrefs(selected.id, { splitRatio: SPLIT_DEFAULT, fitMode });
                        }}
                      >
                        50/50
                      </button>
                    ) : null}
                  </div>
                ) : null}
                <div
                  data-priority-tile={captureIndexOf(item.id)}
                  className={`desktop-sideby-side-tile-frame ${activeMonitorTileClass({ allView: monitor === "all", tileId: item.id, monitors: captureMonitors(), activeIndex: outlineMonitor })}`}
                  style={{ width: tile.width, height: tile.height }}
                  onPointerEnter={() => {
                    hoverIndexRef.current = captureIndexOf(item.id);
                  }}
                  onPointerLeave={() => {
                    const tileIndex = captureIndexOf(item.id);
                    if (hoverIndexRef.current === tileIndex) hoverIndexRef.current = null;
                  }}
                  onPointerDown={() => {
                    const tileIndex = captureIndexOf(item.id);
                    if (priorityMode === "follow") {
                      dwellRef.current = dwellClick(dwellRef.current, tileIndex, Date.now());
                      setFollowIndex(tileIndex);
                    }
                  }}
                >
                  {advStatistics ? (
                  <div className="desktop-tile-adv-control absolute left-2 top-2 z-10 rounded bg-black/60 px-2 py-0.5 text-[10px]">
                    {catchingUp ? "Catching up / resyncing" : live ? `Live ${engine === "webrtc" ? "WebRTC" : "VNC"} Connected` : status === "Stalled" ? "Stalled · Reconnecting..." : "Disconnected — last frame"} · {monitorButtonLabel(item, monitors.findIndex((row) => row.id === item.id))} · {item.width}×{item.height}
                  </div>
                  ) : null}
                  {advStatistics && featureFlags().viewerLayout && monitor === "all" ? (
                    <div
                      className="desktop-monitor-tile-stats desktop-tile-adv-control absolute right-2 top-2 z-10 rounded bg-black/60 px-2 py-0.5 text-[10px]"
                      title={formatMonitorTileTooltip({
                        encoder: monitorStatRow(liveStats?.monitorStats, item.id, captureIndexOf(item.id))?.encoder
                          ?? monitorStatRow(liveStats?.monitorPaths, item.id, captureIndexOf(item.id)),
                        convertPath: monitorStatRow(liveStats?.monitorStats, item.id, captureIndexOf(item.id))?.convertPath,
                        fallbackReason: monitorStatRow(liveStats?.monitorStats, item.id, captureIndexOf(item.id))?.fallbackReason,
                      })}
                    >
                      {formatMonitorTileLabel({
                        index: monitors.findIndex((row) => row.id === item.id),
                        fps: (() => {
                          const index = captureIndexOf(item.id);
                          const reported = monitorStatRow(liveStats?.monitorStats, item.id, index)?.fps;
                          const decoded = liveStats?.fpsByMonitor?.[index];
                          if ((reported == null || reported <= 0) && decoded != null && decoded > 0) return decoded;
                          return reported ?? decoded;
                        })(),
                        cap: monitorStatRow(liveStats?.fpsCap, item.id, captureIndexOf(item.id)),
                        idle: monitorStatRow(liveStats?.idle, item.id, captureIndexOf(item.id)),
                        active: outlineMonitor === captureIndexOf(item.id),
                        bitrateKbps: monitorStatRow(liveStats?.monitorStats, item.id, captureIndexOf(item.id))?.bitrateKbps,
                        targetKbps: monitorStatRow(liveStats?.monitorStats, item.id, captureIndexOf(item.id))?.targetKbps,
                        encoder: monitorStatRow(liveStats?.monitorStats, item.id, captureIndexOf(item.id))?.encoder
                          ?? monitorStatRow(liveStats?.monitorPaths, item.id, captureIndexOf(item.id)),
                        convertPath: monitorStatRow(liveStats?.monitorStats, item.id, captureIndexOf(item.id))?.convertPath,
                        fallbackReason: monitorStatRow(liveStats?.monitorStats, item.id, captureIndexOf(item.id))?.fallbackReason,
                        adapter: (() => {
                          const vendor = monitorStatRow(liveStats?.monitorStats, item.id, captureIndexOf(item.id))?.adapterVendor || item.adapterVendor;
                          return vendor === 0x10de ? "NVIDIA" : vendor === 0x8086 ? "Intel" : vendor === 0x1002 ? "AMD" : undefined;
                        })(),
                      })}
                      <TileEncodeUpscaleHint monitorId={item.id} />
                    </div>
                  ) : null}
                  {advStatistics && featureFlags().viewerPriority && outlineMonitor === captureIndexOf(item.id) ? (
                    <div className="desktop-tile-adv-control absolute bottom-2 right-2 z-10 rounded bg-black/60 px-2 py-0.5 text-[10px] text-[#86efac]">priority</div>
                  ) : null}
                  {featureFlags().viewerPriority ? (
                    <button
                      type="button"
                      className="desktop-tile-adv-control absolute bottom-2 left-2 z-10 rounded bg-black/60 px-2 py-0.5 text-[10px]"
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        setPriorityMode("pin");
                        pinMonitorIdRef.current = item.id;
                        setPinIndex(captureIndexOf(item.id));
                      }}
                    >
                      {priorityMode === "pin" && pinIndex === captureIndexOf(item.id) ? "Pinned" : "Pin"}
                    </button>
                  ) : null}
                  <ZoomViewport
                    wheelZoom={zoomMode}
                    wheelModifier={zoomWheelModifier}
                    onWheelZoom={notifyWheelZoom}
                    enabled={viewOnly}
                    className="h-full w-full"
                    zoomLevel={tileZoom[item.id] ?? 1}
                    onZoomChange={(zoom) => {
                      holdVisibleFrame();
                      tileZoomRef.current[item.id] = zoom;
                      setTileZoom((prev) => (prev[item.id] === zoom ? prev : { ...prev, [item.id]: zoom }));
                      setViewZoomed(Object.values(tileZoomRef.current).some((value) => value > 1));
                      requestZoomKeyframe(captureIndexOf(item.id));
                    }}
                  >
                    <MonitorTile source={screenRef} canvas={canvasRef} engine={engine} monitor={item} virtual={virtual} />
                  </ZoomViewport>
                </div>
              </div>
              );
            })}
          </div>
        ) : null}
        <div
          className={`desktop-canvas-slot relative h-full min-h-0 w-full overflow-hidden ${hideNativeCanvas ? "hidden" : ""} ${frozen && !sideBySide ? "opacity-50" : ""}`}
          style={sideBySide || !webrtcViewerUsesCrop(engine) ? undefined : cropStyle}
        >
          <ZoomViewport
            wheelZoom={zoomMode}
            wheelModifier={zoomWheelModifier}
            onWheelZoom={notifyWheelZoom}
            enabled={viewOnly}
            className="h-full w-full"
            zoomLevel={viewerZoom}
            onZoomChange={(zoom) => {
              holdVisibleFrame();
              tileZoomRef.current.main = zoom;
              setViewerZoom(zoom);
              setViewZoomed(Object.values(tileZoomRef.current).some((value) => value > 1));
              requestZoomKeyframe(selectedMonitorIndex);
            }}
          >
            <div
              ref={screenRef}
              tabIndex={0}
              className={`h-full w-full ${engine === "webrtc" ? "hidden" : ""}`}
              onPointerDown={() => {
                const active = document.activeElement;
                if (active instanceof HTMLElement && isConsoleInputTarget(active)) active.blur();
              }}
            />
            <canvas
              ref={canvasRef}
              tabIndex={0}
              className={`desktop-viewer-canvas ${VIEWER_CANVAS_CLASS} ${engine === "webrtc" ? "" : "hidden"}`}
            />
            <video
              ref={videoRef}
              className="desktop-pip-video"
              muted
              playsInline
              aria-hidden="true"
            />
            <canvas ref={holdFrameRef} className="desktop-hold-frame" style={{ display: "none" }} aria-hidden="true" />
          </ZoomViewport>
        </div>
          </div>
        </div>
        {frozen ? (
          <div className="pointer-events-none absolute inset-0 z-20 flex items-start justify-center bg-black/35 pt-6">
            <span className="status-pill status-pill-disconnected">Disconnected — last frame</span>
          </div>
        ) : null}
        {connecting || ((status === "Live" || status === "Connecting") && !hasFrame && engine === "webrtc") ? (
          <div className="desktop-stage-loader">
            <StageLoader
              active={true}
              stages={DESKTOP_STAGES}
              percent={progress?.percent}
              detail={remoteDesktopProgressDetail(engine)}
            />
          </div>
        ) : null}
        {!mobile ? (
          <div className="rd-stage-overlay">
            <div className="rd-overlay-tl">
              {advStatistics && !showPreview ? (
                <span className={`status-pill ${catchingUp ? "status-pill-catching" : live ? "status-pill-live" : `status-pill-${status.toLowerCase()}`}`}>
                  {liveViewerStatusLabel({
                    live,
                    catchingUp,
                    engine,
                    transport,
                    status,
                    showPreview,
                    replacedByViewer,
                    replacedMessage: VIEWER_REPLACED_MESSAGE,
                  })}
                </span>
              ) : null}
              {advStatistics && (live || status === "Stalled") && liveStats ? <span className={`status-pill ${catchingUp ? "status-pill-catching" : "status-pill-live"}`}>{formatLiveStats(liveStats.fps, liveStats.mbps, liveStats.codec ?? "JPEG", liveStats)}</span> : null}
              {advStatistics && liveStats?.audioDiag ? <span className="status-pill" data-audio-diag="1">{liveStats.audioDiag}</span> : null}
              {audioSuspended ? (
                <button
                  type="button"
                  className="rd-chip is-accent"
                  onClick={() => {
                    unlockDesktopAudio();
                    setAudioSuspended(shouldShowUnmutePrompt(desktopAudioState()));
                  }}
                >
                  Click to unmute audio
                </button>
              ) : null}
              {streamerNeedsUpdate(labStreamerHash, liveStats?.streamerHash) ? <span className="text-xs text-[var(--muted)]">{STREAMER_UPDATE_NOTICE}</span> : null}
              {(streamerLocked ?? device?.locked) || device?.lidClosed || device?.displayOff || captureWarning ? (
                <span className="text-xs text-[var(--muted)]">
                  {(streamerLocked ?? device?.locked) ? "This PC is locked. " : ""}
                  {device?.lidClosed ? "The laptop lid is closed. " : ""}
                  {device?.displayOff && !device?.lidClosed ? "The display is off. " : ""}
                  {captureWarning ? `${captureWarning} ` : ""}
                  {(streamerLocked ?? device?.locked) || device?.lidClosed || device?.displayOff
                    ? "Capture may stay black until the session is unlocked and the display is on."
                    : ""}
                </span>
              ) : null}
            </div>
            {advStatistics ? (
              <div className="rd-overlay-bc">
                {(live || status === "Stalled") ? problemPills.map((pill) => (
                  <span key={pill.id} className="status-pill status-pill-problem" title={pill.title}>{pill.label}</span>
                )) : null}
              </div>
            ) : null}
            <div className="rd-overlay-br" onClick={(event) => event.stopPropagation()}>
              {playerCustomized ? (
                <RdChip label="Reset size" title="Return the player to its automatic size" onClick={resetPlayerSize} />
              ) : null}
              <button
                type="button"
                className="rd-resize-handle"
                aria-label="Resize player"
                title="Drag to resize. Double-click to reset."
                onPointerDown={startPlayerResize}
                onPointerMove={movePlayerResize}
                onPointerUp={endPlayerResize}
                onPointerCancel={endPlayerResize}
                onDoubleClick={resetPlayerSize}
              />
            </div>
          </div>
        ) : null}
      </div>
      </div>
      {!mobile && !theaterLayout ? (
        <button
          type="button"
          className="rd-stage-height-handle"
          aria-label="Resize stage height"
          title="Drag to resize the player height. Double-click to reset."
          onPointerDown={startStageHeightResize}
          onPointerMove={moveStageHeightResize}
          onPointerUp={endStageHeightResize}
          onPointerCancel={endStageHeightResize}
          onDoubleClick={resetStageHeight}
        />
      ) : null}
      {!mobile ? (
      <div ref={remoteBarRef} className="rd-remote-bar desktop-toolbar flex flex-wrap items-center gap-1.5">
        <label className="rd-chip rd-chip-field">
          <RdIcon name="quality" />
          <span>Quality</span>
          <select
            className="input"
            value={quality}
            aria-label="Quality"
            onChange={(e) => {
              qualityTouched.current = true;
              setQuality(Number(e.target.value));
            }}
          >
            {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
        <RdChip icon="camera" label="Grab Screenshot" disabled={!selected || shotRunning} onClick={() => void grabScreenshot()} />
        <RdChip icon="clipboard" label="Clipboard" pressed={clipboardOpen} onClick={() => setClipboardOpen((prev) => !prev)} />
        <RdChip icon="keyboard" label="Ctrl+Alt+Del" disabled={viewOnly || status !== "Live"} onClick={() => rfbRef.current?.sendCtrlAltDel()} />
        <RdChip
          icon="keyboard"
          label={recordingHotkey ? "Press shortcut…" : formatHotkey(hotkey)}
          title="View-only shortcut. Click, then press a new one."
          onClick={() => setRecordingHotkey(true)}
        />
        <RdChip
          icon="cursor"
          label="Click to track"
          pressed={clickToTrack}
          title={clickToTrack ? "Click screen to track" : "Live hover tracking"}
          onClick={() => setClickToTrack((prev) => !prev)}
        />
        <RdChip icon="mic" label="Mic" pressed={mixer.captureMic} title="Capture the microphone" onClick={() => applyMixer({ ...mixer, captureMic: !mixer.captureMic })} />
        <RdChip
          icon="speaker"
          label="Desktop audio"
          pressed={!mixer.muted}
          title={!mixer.muted ? "Remote desktop audio on" : "Remote desktop audio off"}
          onClick={() => setDesktopAudioOn(mixer.muted)}
        />
        <RdChip icon="eye" label="View-Only" pressed={viewOnly} onClick={() => setViewOnly((prev) => !prev)} />
      </div>
      ) : null}
      {sideBySide && !mobile && !theaterLayout ? (
        <p className="rd-hint text-xs text-[var(--muted)]">
          Side-by-side keeps every monitor visible without the Windows stagger. Switch back to Native layout for pixel-accurate placement, or pick a single display.
        </p>
      ) : null}
      {shotOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="panel max-h-[85vh] w-full max-w-5xl overflow-auto p-4">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2 className="font-semibold">Screenshots · {selected?.name ?? "PC"}</h2>
                <p className="text-sm text-[var(--muted)]">{shotStatus}</p>
              </div>
              <button className="btn" onClick={() => setShotOpen(false)}>
                Close
              </button>
            </div>
            <StageLoader active={shotRunning} stages={SCREENSHOT_STAGES} detail={shotStatus} />
            <div className="grid gap-3 md:grid-cols-2">
              {shots.map((rel) => (
                <div key={rel} className="overflow-hidden rounded-lg border border-[var(--line)]">
                  <button className="block w-full" onClick={() => setLightbox(archiveRawUrl(rel))}>
                    <img src={archiveRawUrl(rel)} alt={rel} className="w-full" />
                  </button>
                  <div className="flex justify-end gap-2 p-2">
                    <button className="btn text-xs" onClick={() => setLightbox(archiveRawUrl(rel))}>
                      Expand
                    </button>
                    <a className="btn text-xs" href={archiveRawUrl(rel)} download>
                      Download
                    </a>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}
      {lightbox ? <Lightbox src={lightbox} onClose={() => setLightbox(null)} /> : null}
      <AudioMixer
        open={mixerOpen}
        state={mixer}
        onClose={() => setMixerOpen(false)}
        onChange={applyMixer}
        onRefresh={() => webrtcRef.current?.send({ type: "mixer-refresh" })}
      />
    </div>
  );
}

function portalMobileSheet(node: ReactNode) {
  if (typeof document === "undefined" || !document.body) return node;
  return createPortal(node, document.body);
}

function MonitorTile({
  source,
  canvas,
  engine,
  monitor,
  virtual,
}: {
  source: RefObject<HTMLDivElement | null>;
  canvas: RefObject<HTMLCanvasElement | null>;
  engine: "webrtc" | "vnc";
  monitor: MonitorBounds;
  virtual: { minX: number; minY: number; maxX: number; maxY: number };
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (engine === "webrtc") {
      return;
    }
    let frame = 0;
    const draw = () => {
      const tile = canvasRef.current;
      const src = source.current?.querySelector("canvas");
      const canvasEl = tile;
      if (canvasEl && src && src.width > 0 && src.height > 0) {
        const ctx = canvasEl.getContext("2d");
        if (ctx) {
          if (canvasEl.width !== monitor.width) canvasEl.width = monitor.width;
          if (canvasEl.height !== monitor.height) canvasEl.height = monitor.height;
          const scaleX = src.width / Math.max(1, virtual.maxX - virtual.minX);
          const scaleY = src.height / Math.max(1, virtual.maxY - virtual.minY);
          ctx.drawImage(
            src,
            (monitor.x - virtual.minX) * scaleX,
            (monitor.y - virtual.minY) * scaleY,
            monitor.width * scaleX,
            monitor.height * scaleY,
            0,
            0,
            monitor.width,
            monitor.height,
          );
        }
      }
      frame = window.requestAnimationFrame(draw);
    };
    frame = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(frame);
  }, [canvas, engine, monitor.id, monitor.width, monitor.height, monitor.x, monitor.y, source, virtual.minX, virtual.minY, virtual.maxX, virtual.maxY]);

  return <canvas ref={canvasRef} data-monitor-tile="1" data-monitor-id={monitor.id} className="desktop-viewer-canvas desktop-monitor-tile-canvas" />;
}

function TileEncodeUpscaleHint({ monitorId }: { monitorId: string }) {
  const [hint, setHint] = useState<string | null>(null);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const read = () => {
      const canvas = document.querySelector(`canvas[data-monitor-id="${monitorId}"]`);
      if (!(canvas instanceof HTMLCanvasElement)) {
        setHint(null);
        return;
      }
      const encoded = Number(canvas.dataset.encodedWidth || canvas.width);
      const dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
      setHint(tileEncodeUpscaleWarning(encoded, canvas.clientWidth, dpr));
    };
    read();
    const timer = window.setInterval(read, 1000);
    return () => window.clearInterval(timer);
  }, [monitorId]);
  return hint ? <span className="desktop-encode-upscale-hint">{hint}</span> : null;
}
