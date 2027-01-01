export function monitorPickerVisible(options: {
  online: boolean;
  live: boolean;
  connecting: boolean;
  monitorCount: number;
}): boolean {
  return options.monitorCount > 0 || options.live || options.connecting || options.online;
}

export function canRefreshDisplays(options: { online: boolean; live: boolean; connecting: boolean }): boolean {
  return options.online || options.live || options.connecting;
}

export const SIDEBAR_STORAGE_KEY = "dhd.sidebarCollapsed";

export function readSidebarCollapsed(storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage): boolean {
  return storage?.getItem(SIDEBAR_STORAGE_KEY) === "1";
}

export function writeSidebarCollapsed(collapsed: boolean, storage: Pick<Storage, "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage): void {
  storage?.setItem(SIDEBAR_STORAGE_KEY, collapsed ? "1" : "0");
}

export function formatLiveStats(
  fps: number,
  mbps: number,
  codec = "JPEG",
  extra?: {
    received?: number;
    decoded?: number;
    decodeErrors?: number;
    gap?: number;
    lagMs?: number;
    decodeQueueSize?: number;
    encodePath?: string;
    capturePath?: string;
    fpsByMonitor?: Record<number, number>;
    monitorPaths?: Record<string, string>;
    streamerVersion?: string;
    streamerHash?: string;
    activeMonitor?: number | null;
    fpsCap?: Record<string, number>;
    idle?: Record<string, boolean>;
    slowBy?: string;
    viewerLayout?: boolean;
    targetKbps?: number;
    bitrateScale?: number;
    abrState?: string;
  },
): string {
  const layout = extra?.viewerLayout ?? true;
  const encodePath = softwareEncodeInUse(extra?.encodePath, extra?.monitorPaths) ? "SW" : extra?.encodePath;
  const path = encodePath ? ` · ${encodePath}` : "";
  const capture = extra?.capturePath ? ` · ${extra.capturePath}` : "";
  const version = !layout && (extra?.streamerVersion || extra?.streamerHash)
    ? ` · ${[extra.streamerVersion, extra.streamerHash].filter(Boolean).join("/")}`
    : "";
  const perMonitor = layout ? "" : formatMonitorFps(extra?.fpsByMonitor, extra?.monitorPaths, extra?.fpsCap, extra?.idle, extra?.activeMonitor);
  const overall = displayOverallFps(fps, extra?.fpsByMonitor);
  const fpsLabel = Object.keys(extra?.fpsByMonitor ?? {}).length > 1 ? `main ${overall} FPS` : `${overall} FPS`;
  const target = extra?.targetKbps != null && extra.targetKbps > 0 ? ` · target ${(extra.targetKbps / 1000).toFixed(1)} Mbps` : "";
  const abr = extra?.abrState
    ? ` · ABR ${extra.abrState}${extra.bitrateScale != null ? ` ${extra.bitrateScale.toFixed(2)}` : ""}`
    : "";
  const base = `${fpsLabel}${perMonitor} · ${mbps.toFixed(1)} Mbps${target}${abr} · ${codec}${path}${capture}${version}`;
  if (extra?.received == null && extra?.decoded == null) {
    return base;
  }
  return `${base} · rx ${extra.received ?? 0} · dec ${extra.decoded ?? 0}`;
}

export const PROBLEM_PILL_HOLD_MS = 2000;
export const LAG_PILL_MS = 100;
export const PING_PILL_MS = 150;

export type ProblemPill = { id: string; label: string; title: string };

export function viewerProblemPills(input: {
  encodePath?: string;
  monitorPaths?: Record<string, string>;
  slowBy?: string;
  decodeErrors?: number;
  gap?: number;
  lagMs?: number;
  rttMs?: number;
  networkRttMs?: number;
  streamRttMs?: number;
}): ProblemPill[] {
  const pills: ProblemPill[] = [];
  if (softwareEncodeInUse(input.encodePath, input.monitorPaths)) {
    pills.push({
      id: "sw",
      label: "SW encoding",
      title: "A display is using software H.264. This usually means the hardware encoder failed or the GPU path was unavailable.",
    });
  }
  const networkRtt = input.networkRttMs ?? 0;
  const streamRtt = input.streamRttMs ?? input.rttMs ?? 0;
  let slow = (input.slowBy ?? "").trim();
  if (slow === "their network" && networkRtt > 0 && networkRtt < 120 && streamRtt >= 180) {
    slow = "pipeline";
  }
  if (slow && slow !== "none" && slow !== "idle") {
    pills.push({
      id: "slow",
      label: slow === "pipeline" ? "Slowed by streamer/pipeline delay" : `Slowed by ${slow}`,
      title: slow === "their network"
        ? "Network round-trip time (SSH or ICE ping) is high. The remote link is the limit."
        : slow === "pipeline"
          ? "Stream delay is high while the network ping is fine. Capture, encode, or send pacing is behind."
          : slow === "their CPU"
            ? "The remote CPU is busy and encoding fell back to software."
            : slow === "our streamer"
              ? "Capture, convert, or encode on the streamer is taking too long."
              : "The stream is slower than the selected frame rate. The tooltip names the side that is behind.",
    });
  }
  if ((input.decodeErrors ?? 0) > 0) {
    pills.push({
      id: "errors",
      label: `Errors ${input.decodeErrors}`,
      title: "The viewer failed to decode some frames. A missing keyframe or a damaged packet is the usual cause.",
    });
  }
  if ((input.gap ?? 0) > 0) {
    pills.push({
      id: "gaps",
      label: `Frame gaps ${input.gap}`,
      title: "Received frames are ahead of decoded frames. The viewer is behind the stream.",
    });
  }
  if ((input.lagMs ?? 0) > LAG_PILL_MS) {
    pills.push({
      id: "lag",
      label: `Lag ${Math.round(input.lagMs ?? 0)} ms`,
      title: "Decoded video is more than about 100 ms behind. Network delay or a slow decoder is the usual cause.",
    });
  }
  const pingMs = networkRtt > 0 ? networkRtt : (input.rttMs ?? 0);
  if (pingMs > PING_PILL_MS) {
    pills.push({
      id: "ping",
      label: `High ping ${Math.round(pingMs)} ms`,
      title: "Network ping is above about 150 ms. The path to the remote PC is slow.",
    });
  }
  return pills;
}

export function holdProblemPills(
  previous: ProblemPill[],
  next: ProblemPill[],
  clearedAt: Record<string, number>,
  now: number,
  holdMs = PROBLEM_PILL_HOLD_MS,
): { pills: ProblemPill[]; clearedAt: Record<string, number> } {
  const nextIds = new Set(next.map((pill) => pill.id));
  const kept: ProblemPill[] = [...next];
  const stamps = { ...clearedAt };
  for (const pill of previous) {
    if (nextIds.has(pill.id)) {
      delete stamps[pill.id];
      continue;
    }
    const since = stamps[pill.id] ?? now;
    stamps[pill.id] = since;
    if (now - since < holdMs) kept.push(pill);
    else delete stamps[pill.id];
  }
  return { pills: kept, clearedAt: stamps };
}

export function adapterVendorLabel(vendor?: number | string | null): string {
  const value = typeof vendor === "string" ? vendor.trim() : vendor;
  if (value === 0x10de || value === 4318 || value === "NVIDIA" || value === "nvidia") return "NVIDIA";
  if (value === 0x8086 || value === 32902 || value === "Intel" || value === "intel") return "Intel";
  if (value === 0x1002 || value === 4098 || value === "AMD" || value === "amd") return "AMD";
  if (typeof value === "string" && value) return value;
  return "";
}

export function formatMonitorDisplayName(options: {
  index: number;
  vendor?: number | string | null;
  adapterVendor?: number | string | null;
  internal?: boolean;
  primary?: boolean;
}): string {
  const vendor = adapterVendorLabel(options.vendor ?? options.adapterVendor);
  const n = options.index + 1;
  if (options.internal && vendor) return `Laptop screen (${vendor})`;
  if (options.internal) return "Laptop screen";
  if (vendor === "NVIDIA") return `External (${vendor})`;
  if (vendor) return `Display ${n} (${vendor})`;
  return `Display ${n}`;
}

export function softwareEncodeInUse(encodePath?: string, monitorPaths?: Record<string, string>): boolean {
  if (encodePath === "SW" || encodePath === "software") return true;
  return Object.values(monitorPaths ?? {}).some((path) => path === "SW" || path === "software" || path.startsWith("SW"));
}

export function playerFitSize(options: {
  containerWidth: number;
  availableHeight: number;
  aspect: number;
}): { width: number; height: number } {
  const aspect = Number.isFinite(options.aspect) && options.aspect > 0 ? options.aspect : 16 / 9;
  const availableHeight = Math.max(1, Math.floor(options.availableHeight));
  const fitWidth = Math.max(1, Math.min(options.containerWidth, availableHeight * aspect));
  const width = Math.max(1, Math.floor(fitWidth));
  return { width, height: Math.max(1, Math.min(availableHeight, Math.round(width / aspect))) };
}

export const PLAYER_MIN_WIDTH_PX = 320;

export function playerSizeAtWidth(options: {
  width: number;
  fit: { width: number; height: number };
  aspect: number;
  maxWidth?: number;
}): { width: number; height: number } {
  const aspect = Number.isFinite(options.aspect) && options.aspect > 0 ? options.aspect : 16 / 9;
  const minWidth = Math.min(PLAYER_MIN_WIDTH_PX, options.fit.width);
  const cap = options.maxWidth && options.maxWidth > 0 ? Math.max(minWidth, Math.floor(options.maxWidth)) : options.fit.width;
  const width = Math.round(Math.max(minWidth, Math.min(cap, options.width)));
  const height = Math.round(width / aspect);
  return options.maxWidth ? { width, height } : { width, height: Math.min(options.fit.height, height) };
}

export function resizedPlayerSize(options: {
  fit: { width: number; height: number };
  aspect: number;
  requestedWidth: number;
  maxWidth?: number;
}): { width: number; height: number } {
  if (!(options.requestedWidth > 0)) return options.fit;
  return playerSizeAtWidth({ width: options.requestedWidth, fit: options.fit, aspect: options.aspect, maxWidth: options.maxWidth });
}

export function usablePlayerWidthPref(value: unknown): number {
  const width = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 0;
  return width >= PLAYER_MIN_WIDTH_PX ? width : 0;
}

export function singleMonitorStageSize(options: {
  videoWidth: number;
  videoHeight: number;
  boxWidth: number;
  boxHeight: number;
}): { width: number; height: number } {
  const videoWidth = Math.max(1, options.videoWidth);
  const videoHeight = Math.max(1, options.videoHeight);
  const boxWidth = Math.max(1, options.boxWidth);
  const boxHeight = Math.max(1, options.boxHeight);
  const scale = Math.min(boxWidth / videoWidth, boxHeight / videoHeight);
  let width = Math.max(1, Math.round(videoWidth * scale));
  let height = Math.max(1, Math.round(width * videoHeight / videoWidth));
  if (height > boxHeight) {
    height = Math.max(1, Math.round(boxHeight));
    width = Math.max(1, Math.round(height * videoWidth / videoHeight));
  }
  if (width > boxWidth) {
    width = Math.max(1, Math.round(boxWidth));
    height = Math.max(1, Math.round(width * videoHeight / videoWidth));
  }
  return { width, height };
}

/** Pixel error between a box and the video aspect. The stage must stay within 1px. */
export function stageAspectErrorPx(width: number, height: number, videoWidth: number, videoHeight: number): number {
  const vw = Math.max(1, videoWidth);
  const vh = Math.max(1, videoHeight);
  return Math.abs(width - height * (vw / vh));
}

export const BOTTOM_MARGIN_PRESET_PX = 190;
export const BOTTOM_MARGIN_MAX_PX = 300;
/** Space below the bottom control bar to the viewport edge in theater layout. */
export const THEATER_VIEWPORT_BOTTOM_INSET_PX = 50;
/** @deprecated Use THEATER_VIEWPORT_BOTTOM_INSET_PX; kept for older pins. */
export const THEATER_BOTTOM_RESERVE_PX = THEATER_VIEWPORT_BOTTOM_INSET_PX;
export const STAGE_HEIGHT_MIN_PX = 160;
export const ZOOM_ENCODE_DEBOUNCE_MS = 300;

export function clampBottomMargin(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(BOTTOM_MARGIN_MAX_PX, Math.round(n)));
}

/** Footer space below the connection bar in normal mode (no full-viewport scroll room). */
export function desktopPageFooterPx(_bottomMargin: number): number {
  return 0;
}

/** Legacy alias: normal mode no longer allocates a viewport-sized scroll gutter. */
export function desktopScrollRoomPx(bottomMargin: number, viewportHeight: number): number {
  void viewportHeight;
  return desktopPageFooterPx(bottomMargin);
}

export function playerBottomReservePx(options: { theater: boolean; bottomMargin: number }): number {
  if (options.theater) return 0;
  return clampBottomMargin(options.bottomMargin);
}

export function desktopPageScrollSpacerPx(options: { theater: boolean; bottomMargin: number }): number {
  void options;
  return 0;
}

export function fitAspectInBox(boxWidth: number, boxHeight: number, aspect: number): { width: number; height: number } {
  return playerFitSize({ containerWidth: boxWidth, availableHeight: boxHeight, aspect });
}

/** Theater dual: each tile is exact aspect at its column width; row spans full width with no vertical letterbox. */
export function sideBySideTheaterRowLayout(options: {
  boxWidth: number;
  monitors: { width: number; height: number }[];
  splitRatio: number;
}): { rowWidth: number; rowHeight: number; tiles: { width: number; height: number }[] } {
  const monitors = options.monitors.filter((m) => m.width > 0 && m.height > 0);
  const rowWidth = Math.max(1, Math.floor(options.boxWidth));
  const split = Math.min(0.8, Math.max(0.2, options.splitRatio));
  if (monitors.length < 2) {
    const aspect = monitors[0] ? monitors[0].width / monitors[0].height : 16 / 9;
    const tile = fitAspectAtColumnWidth(rowWidth, aspect);
    return { rowWidth, rowHeight: tile.height, tiles: [tile] };
  }
  const col0 = Math.round(rowWidth * split);
  const col1 = rowWidth - col0;
  const aspects = monitors.map((m) => m.width / m.height);
  const tiles = [
    fitAspectAtColumnWidth(col0, aspects[0] ?? 16 / 9),
    fitAspectAtColumnWidth(col1, aspects[1] ?? 16 / 9),
  ];
  const rowHeight = Math.max(tiles[0]!.height, tiles[1]!.height);
  return { rowWidth, rowHeight, tiles };
}

function fitAspectAtColumnWidth(columnWidth: number, aspect: number): { width: number; height: number } {
  const width = Math.max(1, Math.floor(columnWidth));
  const height = Math.max(1, Math.round(width / Math.max(0.01, aspect)));
  return { width, height };
}

export function sideBySideRowLayout(options: {
  boxWidth: number;
  boxHeight: number;
  monitors: { width: number; height: number }[];
  splitRatio: number;
}): { rowWidth: number; rowHeight: number; tiles: { width: number; height: number }[] } {
  const monitors = options.monitors.filter((m) => m.width > 0 && m.height > 0);
  if (monitors.length === 0) {
    const fit = fitAspectInBox(options.boxWidth, options.boxHeight, 16 / 9);
    return { rowWidth: fit.width, rowHeight: fit.height, tiles: [fit] };
  }
  if (monitors.length === 1) {
    const aspect = monitors[0]!.width / monitors[0]!.height;
    const fit = fitAspectInBox(options.boxWidth, options.boxHeight, aspect);
    return { rowWidth: fit.width, rowHeight: fit.height, tiles: [fit] };
  }
  const split = Math.min(0.8, Math.max(0.2, options.splitRatio));
  const aspects = monitors.map((m) => m.width / m.height);
  // Fill the stage width. Each tile keeps its own aspect, so two 16:9
  // displays make a row about twice as wide as one display. A height cap
  // (the drag handle) scales that row down only when it would overflow.
  let rowWidth = Math.max(1, Math.floor(options.boxWidth));
  let col0 = Math.round(rowWidth * split);
  let col1 = rowWidth - col0;
  let tiles = [
    fitAspectAtColumnWidth(col0, aspects[0]!),
    fitAspectAtColumnWidth(col1, aspects[1]!),
  ];
  let rowHeight = Math.max(tiles[0]!.height, tiles[1]!.height);
  if (options.boxHeight > 0 && rowHeight > options.boxHeight) {
    const scale = options.boxHeight / rowHeight;
    rowWidth = Math.max(1, Math.floor(rowWidth * scale));
    col0 = Math.max(1, Math.round(rowWidth * split));
    col1 = Math.max(1, rowWidth - col0);
    tiles = [
      fitAspectAtColumnWidth(col0, aspects[0]!),
      fitAspectAtColumnWidth(col1, aspects[1]!),
    ];
    rowHeight = Math.max(tiles[0]!.height, tiles[1]!.height);
  }
  return { rowWidth, rowHeight, tiles };
}

export function clampStageHeightPx(height: number, minHeight: number, maxHeight: number): number {
  const min = Math.max(STAGE_HEIGHT_MIN_PX, Math.round(minHeight));
  const max = Math.max(min, Math.round(maxHeight));
  const value = Math.round(height);
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  return Math.max(min, Math.min(max, value));
}

/** True when the decoded frame is smaller than the on-screen tile (upscale). */
export function tileEncodeUpscaleWarning(encodedWidth: number, displayWidth: number, devicePixelRatio = 1): string | null {
  const w = Math.max(0, Math.round(encodedWidth));
  const shown = Math.max(0, Math.round(displayWidth * Math.max(1, devicePixelRatio)));
  if (w < 1 || shown < 1 || w >= shown * 0.98) return null;
  return `Stream ${w}px wide, shown at ${shown}px`;
}

export function shouldRequestZoomEncode(options: { now: number; lastInputAt: number; debounceMs?: number }): boolean {
  const debounce = options.debounceMs ?? ZOOM_ENCODE_DEBOUNCE_MS;
  return options.now - options.lastInputAt >= debounce;
}

export function holdLastDecodedFrame(source: CanvasImageSource & { width: number; height: number }, hold: HTMLCanvasElement): boolean {
  const width = Math.max(0, source.width || 0);
  const height = Math.max(0, source.height || 0);
  if (width < 1 || height < 1) return false;
  if (hold.width !== width) hold.width = width;
  if (hold.height !== height) hold.height = height;
  const ctx = hold.getContext("2d");
  if (!ctx) return false;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, width, height);
  return true;
}

export function formatMonitorTileLabel(options: {
  index: number;
  fps?: number;
  cap?: number;
  idle?: boolean;
  active?: boolean;
  bitrateKbps?: number;
  targetKbps?: number;
  encoder?: string;
  convertPath?: string;
  fallbackReason?: string;
  adapter?: string;
}): string {
  const bits = [`${Math.max(0, Math.round(options.fps ?? 0))} FPS`];
  if (options.cap != null) bits.push(`cap ${options.cap}`);
  bits.push(options.active ? "active" : options.idle ? "idle" : "live");
  if (options.bitrateKbps != null) bits.push(`${Math.max(0, Math.round(options.bitrateKbps))} kbps`);
  if (options.targetKbps != null && options.targetKbps > 0) bits.push(`target ${Math.max(0, Math.round(options.targetKbps))} kbps`);
  const path = formatMonitorEncodePath(options.encoder, options.convertPath);
  if (path) bits.push(path);
  if (options.adapter) bits.push(options.adapter);
  const cpuCopy = path.includes("CPU") || options.convertPath === "CPU";
  const software = options.encoder === "SW" || options.encoder === "JPEG" || path === "SW" || path.startsWith("SW");
  if (options.fallbackReason && (software || cpuCopy || options.fallbackReason.includes("unavailable"))) {
    bits.push(software || options.fallbackReason.includes("software") ? options.fallbackReason : options.fallbackReason);
  } else if (software && !options.fallbackReason) {
    bits.push("software fallback, reason missing");
  } else if (cpuCopy && !options.fallbackReason) {
    bits.push("CPU copy, reason missing");
  }
  return bits.join(" · ");
}

export function formatMonitorEncodePath(encoder?: string, convertPath?: string): string {
  if (!encoder && !convertPath) return "";
  if (encoder === "SW" || encoder === "JPEG" || encoder === "pending") return encoder;
  if (encoder?.includes(" · ")) return encoder;
  if (convertPath?.startsWith("GPU shared")) return encoder ? `${encoder.replace(/ CPU$/, "")} · ${convertPath}` : convertPath;
  const name = encoder?.replace(/ CPU$/, "") ?? "";
  const convert = convertPath === "GPU" ? "readback" : convertPath === "CPU" ? "CPU" : convertPath;
  if (name && convert) return `${name} · ${convert}`;
  return name || convert || "";
}

export function formatMonitorTileTooltip(options: { encoder?: string; convertPath?: string; fallbackReason?: string }): string {
  const path = formatMonitorEncodePath(options.encoder, options.convertPath);
  if (options.fallbackReason) return path ? `${path} · ${options.fallbackReason}` : options.fallbackReason;
  return path;
}

export function displayOverallFps(fps: number, fpsByMonitor?: Record<number, number>): number {
  const values = Object.values(fpsByMonitor ?? {}).filter((value) => Number.isFinite(value));
  const viewer = Math.max(0, Math.round(fps));
  if (values.length === 0) return viewer;
  const host = Math.max(0, Math.round(Math.max(...values)));
  if (host === 0 && viewer > 0) return viewer;
  return host;
}

export function formatMonitorFps(
  fpsByMonitor?: Record<number, number>,
  monitorPaths?: Record<string, string>,
  fpsCap?: Record<string, number>,
  idle?: Record<string, boolean>,
  activeMonitor?: number | null,
): string {
  const indexes = new Set([
    ...Object.keys(fpsByMonitor ?? {}).map(Number),
    ...Object.keys(monitorPaths ?? {}).map(Number),
    ...Object.keys(fpsCap ?? {}).map(Number),
    ...Object.keys(idle ?? {}).map(Number),
  ]);
  if (indexes.size <= 1 && Object.keys(monitorPaths ?? {}).length <= 1 && Object.keys(fpsCap ?? {}).length <= 1) {
    const only = [...indexes][0];
    const path = only != null ? monitorPaths?.[String(only)] : undefined;
    if (!path || indexes.size <= 1) return "";
  }
  const parts = [...indexes]
    .sort((a, b) => a - b)
    .map((index) => {
      const rate = Math.max(0, Math.round(fpsByMonitor?.[index] ?? 0));
      const path = monitorPaths?.[String(index)];
      const cap = fpsCap?.[String(index)];
      const state = activeMonitor === index ? "active" : idle?.[String(index)] ? "idle" : "";
      const bits = [`m${index}`, `${rate} FPS`];
      if (cap != null) bits.push(`cap ${cap}`);
      if (state) bits.push(state);
      if (path) bits.push(path);
      return bits.join(" ");
    });
  return parts.length > 0 ? ` (${parts.join(" · ")})` : "";
}

export const ACTIVE_MONITOR_TILE_CLASS = "desktop-monitor-tile-active";

export function activeMonitorTileClass(options: {
  allView: boolean;
  tileId: string;
  monitors: Array<{ id: string }>;
  activeIndex: number | null | undefined;
}): string {
  if (!options.allView || options.activeIndex == null || options.activeIndex < 0) return "";
  const active = options.monitors[options.activeIndex];
  return active?.id === options.tileId ? ACTIVE_MONITOR_TILE_CLASS : "";
}

export const STREAMER_UPDATE_NOTICE = "Reconnect to update streamer";

export function streamerNeedsUpdate(labHash?: string | null, runningHash?: string | null): boolean {
  if (!labHash || !runningHash) return false;
  const lab = labHash.toLowerCase();
  const running = runningHash.toLowerCase();
  return lab !== running && !lab.startsWith(running) && !running.startsWith(lab);
}

export function liveViewerStatusLabel(options: {
  live: boolean;
  catchingUp: boolean;
  engine: "webrtc" | "vnc";
  transport?: "webrtc" | "ws" | null;
  status: string;
  showPreview: boolean;
  replacedByViewer: boolean;
  replacedMessage: string;
}): string {
  if (options.catchingUp && (options.live || options.status === "Live" || options.status === "Stalled")) {
    return "Catching up / resyncing";
  }
  if (options.live) {
    return `Live ${options.engine === "webrtc" ? (options.transport === "ws" ? "WebRTC (WS relay)" : "WebRTC") : "VNC"} Connected`;
  }
  if (options.showPreview) return "Preview · Disconnected";
  if (options.status === "Connecting") return "● Connecting";
  if (options.status === "Stalled") return "Stalled · Reconnecting...";
  if (options.status === "Disconnected") return options.replacedByViewer ? options.replacedMessage : "● Disconnected";
  return "Idle";
}

export function vncCodecLabel(quality = 6): string {
  return quality <= 3 ? "VNC/JPEG" : "VNC/Tight";
}

/** TightVNC has no documented share-rect; the viewer crops a full virtual desktop. */
export const VNC_FULL_DESKTOP_NOTE =
  "VNC always encodes the full desktop, even when one monitor is selected. TightVNC has no server-side clip for a single display, so the viewer crops in the browser.";

export function vncSingleMonitorNote(engine: "webrtc" | "vnc", monitor: string, monitorCount: number): string | null {
  if (engine !== "vnc" || monitorCount < 2 || !monitor || monitor === "all") return null;
  return VNC_FULL_DESKTOP_NOTE;
}

export function vncLiveStats(frames: number, bytes: number, elapsedMs: number, quality = 6): { fps: number; mbps: number; codec: string } {
  const elapsed = Math.max(0.001, elapsedMs / 1000);
  return {
    fps: frames / elapsed,
    mbps: (bytes * 8) / elapsed / 1_000_000,
    codec: vncCodecLabel(quality),
  };
}

export function webrtcViewerUsesCrop(_engine: "webrtc" | "vnc"): boolean {
  return false;
}

export const VIEWER_CANVAS_CLASS = "desktop-viewer-canvas-fill";

export const MIXER_HOLD_MS = 1500;

export function sideBySideTileSource(engine: "webrtc" | "vnc"): "canvas" | "vnc" {
  return engine === "webrtc" ? "canvas" : "vnc";
}

export function sideBySideLayoutVisible(options: {
  sideBySide: boolean;
  status: string;
  hasFrame: boolean;
}): boolean {
  if (!options.sideBySide) return false;
  if (options.status === "Connecting" || options.status === "Live" || options.status === "Stalled") return true;
  return options.status === "Disconnected" && options.hasFrame;
}

export function nativeCanvasHidden(options: { sideBySide: boolean; showPreview: boolean }): boolean {
  return options.sideBySide || options.showPreview;
}

export function holdMixerControls(holds: Record<string, number>, keys: string[], now = Date.now(), holdMs = MIXER_HOLD_MS): Record<string, number> {
  const next = { ...holds };
  for (const key of keys) next[key] = now + holdMs;
  return next;
}

export function mixerControlHeld(holds: Record<string, number>, key: string, now = Date.now()): boolean {
  return (holds[key] ?? 0) > now;
}

export interface MixerDeltaSession {
  pid: number;
  volume: number;
  muted: boolean;
}

export interface MixerDeltaState {
  master: number;
  muted: boolean;
  captureMic: boolean;
  micVolume: number;
  micBoost?: boolean;
  micAgc?: boolean;
  autoDuck?: boolean;
  voiceIsolation?: boolean;
  voiceIsolationMode?: string;
  roomBoost?: boolean;
  separateMic?: boolean;
  noiseAwareAgc?: boolean;
  micDevice: string;
  outputDevice: string;
  sessions: MixerDeltaSession[];
}

export function mixerDeltaMessages(prev: MixerDeltaState, next: MixerDeltaState): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  if (next.master !== prev.master || next.muted !== prev.muted) {
    messages.push({ type: "mixer-master", master: next.master, muted: next.muted });
  }
  if (
    next.captureMic !== prev.captureMic ||
    next.micVolume !== prev.micVolume ||
    next.micDevice !== prev.micDevice ||
    Boolean(next.micBoost) !== Boolean(prev.micBoost) ||
    Boolean(next.micAgc) !== Boolean(prev.micAgc) ||
    Boolean(next.autoDuck) !== Boolean(prev.autoDuck) ||
    Boolean(next.voiceIsolation) !== Boolean(prev.voiceIsolation) ||
    (next.voiceIsolationMode ?? "light") !== (prev.voiceIsolationMode ?? "light") ||
    Boolean(next.roomBoost) !== Boolean(prev.roomBoost) ||
    Boolean(next.separateMic) !== Boolean(prev.separateMic) ||
    Boolean(next.noiseAwareAgc) !== Boolean(prev.noiseAwareAgc)
  ) {
    messages.push({
      type: "mixer-mic",
      captureMic: next.captureMic,
      micVolume: next.micVolume,
      micDevice: next.micDevice,
      micBoost: Boolean(next.micBoost),
      micAgc: next.micAgc !== false,
      autoDuck: next.autoDuck !== false,
      voiceIsolation: next.voiceIsolation !== false,
      voiceIsolationMode: next.voiceIsolationMode === "standard" || next.voiceIsolationMode === "strong" ? next.voiceIsolationMode : "light",
      separateMic: false,
      noiseAwareAgc: false,
    });
  }
  if (next.outputDevice !== prev.outputDevice) {
    messages.push({ type: "mixer-output", outputDevice: next.outputDevice });
  }
  const previous = new Map(prev.sessions.map((session) => [session.pid, session]));
  for (const session of next.sessions) {
    const before = previous.get(session.pid);
    if (!before || before.volume !== session.volume || before.muted !== session.muted) {
      messages.push({ type: "mixer-app", pid: session.pid, volume: session.volume, muted: session.muted });
    }
  }
  return messages;
}

export type WebrtcJsonKind = "mixer" | "mixer-warning" | "fatal-error" | "heartbeat" | "codec" | "replaced" | "other";

export function classifyWebrtcJson(payload: { type?: string; error?: string }): WebrtcJsonKind {
  if (payload.type === "mixer-error") return "mixer-warning";
  if (payload.type === "mixer") return payload.error ? "mixer-warning" : "mixer";
  if (payload.type === "error" && payload.error) return "fatal-error";
  if (payload.type === "replaced") return "replaced";
  if (payload.type === "pong" || payload.type === "codec") return payload.type === "codec" ? "codec" : "heartbeat";
  return "other";
}

export const MIXER_SLIDER_DEBOUNCE_MS = 70;

export function mixerSliderOnlyChange(prev: MixerDeltaState, next: MixerDeltaState): boolean {
  return (
    next.captureMic === prev.captureMic &&
    next.micDevice === prev.micDevice &&
    Boolean(next.micBoost) === Boolean(prev.micBoost) &&
    Boolean(next.micAgc) === Boolean(prev.micAgc) &&
    Boolean(next.autoDuck) === Boolean(prev.autoDuck) &&
    Boolean(next.voiceIsolation) === Boolean(prev.voiceIsolation) &&
    (next.voiceIsolationMode ?? "light") === (prev.voiceIsolationMode ?? "light") &&
    Boolean(next.roomBoost) === Boolean(prev.roomBoost) &&
    next.outputDevice === prev.outputDevice &&
    JSON.stringify(next.sessions) === JSON.stringify(prev.sessions) &&
    (next.master !== prev.master || next.muted !== prev.muted || next.micVolume !== prev.micVolume)
  );
}

export const CLICK_TO_TRACK_KEY = "dhd.clickToTrack";

export function readClickToTrack(storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage): boolean {
  const raw = storage?.getItem(CLICK_TO_TRACK_KEY);
  if (raw == null) return true;
  return raw !== "0";
}

export function writeClickToTrack(enabled: boolean, storage: Pick<Storage, "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage): void {
  storage?.setItem(CLICK_TO_TRACK_KEY, enabled ? "1" : "0");
}

export function createClickToTrack(initialEnabled = true): {
  enabled: () => boolean;
  engaged: () => boolean;
  setEnabled: (next: boolean) => void;
  setViewOnly: (viewOnly: boolean) => void;
  onCanvasDown: () => void;
  onOutside: () => void;
  onBlur: () => void;
  onDisconnect: () => void;
  shouldSendMove: () => boolean;
  cue: () => string;
} {
  let enabled = initialEnabled;
  let engaged = false;
  let viewOnly = true;
  const release = () => {
    engaged = false;
  };
  return {
    enabled: () => enabled,
    engaged: () => engaged,
    setEnabled: (next: boolean) => {
      enabled = next;
      if (!enabled) release();
    },
    setViewOnly: (next: boolean) => {
      viewOnly = next;
      if (viewOnly) release();
    },
    onCanvasDown: () => {
      if (!viewOnly && enabled) engaged = true;
    },
    onOutside: release,
    onBlur: release,
    onDisconnect: release,
    shouldSendMove: () => {
      if (viewOnly) return false;
      if (!enabled) return true;
      return engaged;
    },
    cue: () => {
      if (viewOnly) return "";
      if (!enabled) return "Live hover tracking";
      return engaged ? "Tracking mouse" : "Click screen to track";
    },
  };
}

export function mixerWarningText(payload: { type?: string; error?: string }): string | null {
  if ((payload.type === "mixer-error" || payload.type === "mixer") && payload.error) return payload.error;
  return null;
}

export interface DesktopMonitorRect {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CssRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function virtualDesktopBounds(monitors: DesktopMonitorRect[]): { minX: number; minY: number; width: number; height: number } {
  if (monitors.length === 0) return { minX: 0, minY: 0, width: 0, height: 0 };
  let minX = monitors[0]!.x;
  let minY = monitors[0]!.y;
  let maxX = monitors[0]!.x + monitors[0]!.width;
  let maxY = monitors[0]!.y + monitors[0]!.height;
  for (const monitor of monitors.slice(1)) {
    minX = Math.min(minX, monitor.x);
    minY = Math.min(minY, monitor.y);
    maxX = Math.max(maxX, monitor.x + monitor.width);
    maxY = Math.max(maxY, monitor.y + monitor.height);
  }
  return { minX, minY, width: maxX - minX, height: maxY - minY };
}

export function canvasContentBox(
  rect: CssRect,
  sourceWidth: number,
  sourceHeight: number,
  fit: "contain-top" | "cover",
): CssRect {
  if (rect.width <= 0 || rect.height <= 0 || sourceWidth <= 0 || sourceHeight <= 0) {
    return { left: rect.left, top: rect.top, width: Math.max(0, rect.width), height: Math.max(0, rect.height) };
  }
  const scale = fit === "cover" ? Math.max(rect.width / sourceWidth, rect.height / sourceHeight) : Math.min(rect.width / sourceWidth, rect.height / sourceHeight);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  return {
    left: rect.left + (rect.width - width) / 2,
    top: fit === "contain-top" ? rect.top : rect.top + (rect.height - height) / 2,
    width,
    height,
  };
}

export function pointerNormalized(
  clientX: number,
  clientY: number,
  rect: CssRect,
  sourceWidth: number,
  sourceHeight: number,
  fit: "contain-top" | "cover",
): { u: number; v: number } | null {
  const box = canvasContentBox(rect, sourceWidth, sourceHeight, fit);
  if (box.width <= 0 || box.height <= 0) return null;
  const u = (clientX - box.left) / box.width;
  const v = (clientY - box.top) / box.height;
  if (u < 0 || v < 0 || u > 1 || v > 1) return null;
  return { u, v };
}

export function mapPointerToDesktop(options: {
  clientX: number;
  clientY: number;
  rect: CssRect;
  sourceWidth: number;
  sourceHeight: number;
  fit: "contain-top" | "cover";
  monitors: DesktopMonitorRect[];
  activeMonitor: string;
  tileMonitor?: DesktopMonitorRect | null;
}): { x: number; y: number } | null {
  const uv = pointerNormalized(options.clientX, options.clientY, options.rect, options.sourceWidth, options.sourceHeight, options.fit);
  if (!uv) return null;
  const tile = options.tileMonitor;
  if (tile) {
    return {
      x: Math.round(tile.x + uv.u * tile.width),
      y: Math.round(tile.y + uv.v * tile.height),
    };
  }
  if (options.activeMonitor && options.activeMonitor !== "all") {
    const selected = options.monitors.find((item) => item.id === options.activeMonitor);
    if (selected) {
      return {
        x: Math.round(selected.x + uv.u * selected.width),
        y: Math.round(selected.y + uv.v * selected.height),
      };
    }
  }
  const bounds = virtualDesktopBounds(options.monitors);
  if (bounds.width <= 0 || bounds.height <= 0) {
    return {
      x: Math.round(uv.u * options.sourceWidth),
      y: Math.round(uv.v * options.sourceHeight),
    };
  }
  return {
    x: Math.round(bounds.minX + uv.u * bounds.width),
    y: Math.round(bounds.minY + uv.v * bounds.height),
  };
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) return true;
  return Boolean(target.closest(".log-drawer, .log-float, .terminal-pane, .xterm"));
}

export function createViewOnlyGate(initial: boolean): { viewOnly: () => boolean; setViewOnly: (next: boolean) => void; allowsInput: () => boolean } {
  let viewOnly = initial;
  return {
    viewOnly: () => viewOnly,
    setViewOnly: (next: boolean) => {
      viewOnly = next;
    },
    allowsInput: () => !viewOnly,
  };
}
