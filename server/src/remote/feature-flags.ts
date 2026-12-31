export const FEATURE_FLAG_ENV = {
  audioJitter: "DHD_AUDIO_JITTER",
  audioLimiter: "DHD_AUDIO_LIMITER",
  mixerSessions: "DHD_MIXER_SESSIONS",
  hiddenTab: "DHD_HIDDEN_TAB",
  activeMonitor: "DHD_ACTIVE_MONITOR",
  monitorStats: "DHD_MONITOR_STATS",
  gpuConvert: "DHD_GPU_CONVERT",
  stageDiag: "DHD_STAGE_DIAG",
  viewerLayout: "DHD_VIEWER_LAYOUT",
  keepSession: "DHD_KEEP_SESSION",
  floatConsole: "DHD_FLOAT_CONSOLE",
  idleVerify: "DHD_IDLE_VERIFY",
  viewerPriority: "DHD_VIEWER_PRIORITY",
  cpuBackoff: "DHD_CPU_BACKOFF",
  parallelMonitors: "DHD_PARALLEL_MONITORS",
  zeroCopy: "DHD_ZERO_COPY",
  pipVideo: "DHD_PIP_VIDEO",
  crossAdapterShare: "DHD_CROSS_ADAPTER_SHARE",
} as const;

export type FeatureFlagName = keyof typeof FEATURE_FLAG_ENV;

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

export function parseFlagValue(raw: string | undefined, fallback: boolean): boolean {
  if (raw == null) return fallback;
  const value = raw.trim().toLowerCase();
  if (!value) return fallback;
  if (value === "0" || value === "false" || value === "off" || value === "no" || value === "disable" || value === "disabled") {
    return false;
  }
  if (value === "1" || value === "true" || value === "on" || value === "yes" || value === "enable" || value === "enabled") {
    return true;
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric !== 0;
  return fallback;
}

export function readFeatureFlags(env: NodeJS.ProcessEnv = process.env): FeatureFlags {
  return {
    audioJitter: parseFlagValue(env[FEATURE_FLAG_ENV.audioJitter], true),
    audioLimiter: parseFlagValue(env[FEATURE_FLAG_ENV.audioLimiter], true),
    mixerSessions: parseFlagValue(env[FEATURE_FLAG_ENV.mixerSessions], true),
    hiddenTab: parseFlagValue(env[FEATURE_FLAG_ENV.hiddenTab], true),
    activeMonitor: parseFlagValue(env[FEATURE_FLAG_ENV.activeMonitor], true),
    monitorStats: parseFlagValue(env[FEATURE_FLAG_ENV.monitorStats], true),
    gpuConvert: parseFlagValue(env[FEATURE_FLAG_ENV.gpuConvert], true),
    stageDiag: parseFlagValue(env[FEATURE_FLAG_ENV.stageDiag], true),
    viewerLayout: parseFlagValue(env[FEATURE_FLAG_ENV.viewerLayout], true),
    keepSession: parseFlagValue(env[FEATURE_FLAG_ENV.keepSession], true),
    floatConsole: parseFlagValue(env[FEATURE_FLAG_ENV.floatConsole], true),
    idleVerify: parseFlagValue(env[FEATURE_FLAG_ENV.idleVerify], true),
    viewerPriority: parseFlagValue(env[FEATURE_FLAG_ENV.viewerPriority], true),
    cpuBackoff: parseFlagValue(env[FEATURE_FLAG_ENV.cpuBackoff], true),
    parallelMonitors: parseFlagValue(env[FEATURE_FLAG_ENV.parallelMonitors], true),
    zeroCopy: parseFlagValue(env[FEATURE_FLAG_ENV.zeroCopy], true),
    pipVideo: parseFlagValue(env[FEATURE_FLAG_ENV.pipVideo], true),
    crossAdapterShare: parseFlagValue(env[FEATURE_FLAG_ENV.crossAdapterShare], true),
  };
}

const STREAMER_FLAG_ARGS: Array<[keyof FeatureFlags, string]> = [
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
  ["idleVerify", "idle-verify"],
  ["viewerPriority", "viewer-priority"],
  ["cpuBackoff", "cpu-backoff"],
  ["parallelMonitors", "parallel-monitors"],
  ["zeroCopy", "zero-copy"],
  ["crossAdapterShare", "cross-adapter-share"],
];

/** Extra streamer CLI args. Defaults are ON, so only OFF flags are passed. */
export function streamerFlagArgs(flags: FeatureFlags = readFeatureFlags()): string {
  return STREAMER_FLAG_ARGS.filter(([key]) => !flags[key])
    .map(([, name]) => ` --${name}=false`)
    .join("");
}

export function featureFlagsQuery(flags: FeatureFlags = readFeatureFlags()): string {
  return [...STREAMER_FLAG_ARGS, ["floatConsole", "float-console"] as [keyof FeatureFlags, string]]
    .map(([key, name]) => `${name}=${flags[key] ? "1" : "0"}`)
    .concat([`pip-video=${flags.pipVideo ? "1" : "0"}`, `cross-adapter-share=${flags.crossAdapterShare ? "1" : "0"}`])
    .join("&");
}

export function mergeFeatureFlags(base: FeatureFlags, overlay?: Partial<FeatureFlags> | null): FeatureFlags {
  if (!overlay) return { ...base };
  return { ...base, ...overlay };
}

export function readFeatureFlagsFromSearch(search: string, base: FeatureFlags = readFeatureFlags()): FeatureFlags {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const next = { ...base };
  for (const [key, query] of [...STREAMER_FLAG_ARGS, ["floatConsole", "float-console"] as [keyof FeatureFlags, string], ["pipVideo", "pip-video"] as [keyof FeatureFlags, string], ["crossAdapterShare", "cross-adapter-share"] as [keyof FeatureFlags, string]]) {
    const raw = params.get(query);
    if (raw != null && raw !== "") next[key] = parseFlagValue(raw, base[key]);
  }
  return next;
}

export function readFeatureFlagsFromUnknown(value: unknown, base: FeatureFlags = readFeatureFlags()): FeatureFlags {
  if (!value || typeof value !== "object") return { ...base };
  const overlay = value as Partial<Record<keyof FeatureFlags, unknown>>;
  const next = { ...base };
  for (const key of Object.keys(DEFAULT_FEATURE_FLAGS) as Array<keyof FeatureFlags>) {
    if (typeof overlay[key] === "boolean") next[key] = overlay[key] as boolean;
  }
  return next;
}
