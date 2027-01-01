export interface FeatureFlags {
  audioJitter: boolean;
  audioLimiter: boolean;
  mixerSessions: boolean;
  hiddenTab: boolean;
  activeMonitor: boolean;
  monitorStats: boolean;
  gpuConvert: boolean;
  stageDiag: boolean;
  viewerLayout: boolean;
  keepSession: boolean;
  floatConsole: boolean;
  idleVerify: boolean;
  viewerPriority: boolean;
  cpuBackoff: boolean;
  parallelMonitors: boolean;
  zeroCopy: boolean;
  pipVideo: boolean;
  crossAdapterShare: boolean;
}

export const DEFAULT_FEATURE_FLAGS: FeatureFlags = {
  audioJitter: true,
  audioLimiter: true,
  mixerSessions: true,
  hiddenTab: true,
  activeMonitor: true,
  monitorStats: true,
  gpuConvert: true,
  stageDiag: true,
  viewerLayout: true,
  keepSession: true,
  floatConsole: true,
  idleVerify: true,
  viewerPriority: true,
  cpuBackoff: true,
  parallelMonitors: true,
  zeroCopy: true,
  pipVideo: true,
  crossAdapterShare: true,
};

const QUERY_KEYS: Array<[keyof FeatureFlags, string]> = [
  ["audioJitter", "audio-jitter"],
  ["audioLimiter", "audio-limiter"],
  ["mixerSessions", "mixer-sessions"],
  ["hiddenTab", "hidden-tab"],
  ["activeMonitor", "active-monitor"],
  ["monitorStats", "monitor-stats"],
  ["gpuConvert", "gpu-convert"],
  ["stageDiag", "stage-diag"],
  ["viewerLayout", "viewer-layout"],
  ["keepSession", "keep-session"],
  ["floatConsole", "float-console"],
  ["idleVerify", "idle-verify"],
  ["viewerPriority", "viewer-priority"],
  ["cpuBackoff", "cpu-backoff"],
  ["parallelMonitors", "parallel-monitors"],
  ["zeroCopy", "zero-copy"],
  ["pipVideo", "pip-video"],
  ["crossAdapterShare", "cross-adapter-share"],
];

function parseQueryFlag(raw: string | null, fallback: boolean): boolean {
  if (raw == null || raw === "") return fallback;
  const value = raw.trim().toLowerCase();
  if (value === "0" || value === "false" || value === "off") return false;
  if (value === "1" || value === "true" || value === "on") return true;
  return fallback;
}

export function readFeatureFlagsFromSearch(
  search = typeof window === "undefined" ? "" : window.location.search,
  base: FeatureFlags = DEFAULT_FEATURE_FLAGS,
): FeatureFlags {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const next = { ...base };
  for (const [key, query] of QUERY_KEYS) {
    const raw = params.get(query);
    if (raw != null && raw !== "") next[key] = parseQueryFlag(raw, base[key]);
  }
  return next;
}

export function mergeFeatureFlags(base: FeatureFlags, overlay?: Partial<FeatureFlags> | null): FeatureFlags {
  if (!overlay) return { ...base };
  return { ...base, ...overlay };
}

export function resolveViewerFeatureFlags(
  serverFlags?: Partial<FeatureFlags> | null,
  search = typeof window === "undefined" ? "" : window.location.search,
): FeatureFlags {
  return readFeatureFlagsFromSearch(search, mergeFeatureFlags(DEFAULT_FEATURE_FLAGS, serverFlags));
}

let current: FeatureFlags = { ...DEFAULT_FEATURE_FLAGS };

export function setFeatureFlags(next: FeatureFlags): void {
  current = { ...next };
}

export function featureFlags(): FeatureFlags {
  return current;
}

export function resetFeatureFlagsForTest(): void {
  current = { ...DEFAULT_FEATURE_FLAGS };
}
