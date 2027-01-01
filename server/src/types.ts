export type SshRouteId = "grokbot" | "lab";
export type SshRouteMode = "auto" | SshRouteId;
export type HostRouteOverride = "inherit" | SshRouteMode;
export type ConnectionMode = "zerotier" | "lan" | "tailscale" | "ipv6";

export interface RouteEndpoint {
  host: string;
  port: number;
}

export interface Socks5Prefs {
  enabled: boolean;
  host: string;
  port: number;
}

export interface FriendHost {
  id: string;
  name: string;
  hostname: string;
  zerotierIp: string;
  sshUsername: string;
  sshPort: number;
  sshKeyPath: string;
  notes: string;
  connectionMode?: ConnectionMode;
  machineId?: string;
  lanExpiryDays?: number;
  lastConnectedAt?: string;
  routes: {
    lab: RouteEndpoint;
    grokbot: RouteEndpoint | null;
  };
  routeOverride: HostRouteOverride;
  primaryRoute: SshRouteId;
  autoFailover: boolean;
  hidden?: boolean;
}

export type RelayModePref = "on" | "off";

export interface DashboardPrefs {
  sshRoute: SshRouteMode;
  socks5Enabled: boolean;
  socks5Host: string;
  socks5Port: number;
  zerotierNetworkId: string;
  zerotierApiToken: string;
  relayMode: RelayModePref;
  silentMode: boolean;
}

export function resolveRelayMode(prefs: Pick<DashboardPrefs, "relayMode"> | { relayMode?: string | null }): boolean {
  return prefs.relayMode === "on";
}

export interface HostsFile {
  hosts: FriendHost[];
}

export type HostPathKind = "mesh" | "ipv6-tunnel" | "ipv4-tunnel";

export interface HostStatus {
  hostId: string;
  online: boolean;
  lastSeen: string | null;
  lastChecked: string | null;
  latencyMs: number | null;
  error: string | null;
  activeRoute: SshRouteId | null;
  activeRouteLabel: string | null;
  routeMode: SshRouteMode;
  locked?: boolean | null;
  lockStateChangedAt?: string;
  leakWarning?: { owned: number; old: number; at: string } | null;
  pathKind?: HostPathKind | null;
}

export type JobKind = "scan" | "screenshot" | "action" | "run-file";

export type JobState = "running" | "succeeded" | "failed";

export interface JobRecord {
  id: string;
  kind: JobKind;
  hostId: string;
  hostName: string;
  hostname: string;
  state: JobState;
  startedAt: string;
  finishedAt: string | null;
  lines: string[];
  error: string | null;
  archiveRelPath: string | null;
  screenshots: string[];
  result: Record<string, unknown> | null;
}

export interface ArchiveSession {
  id: string;
  files: string[];
  empty?: boolean;
  failed?: boolean;
  screenshots?: string[];
  sizeBytes?: number;
  date?: string;
}

export interface ArchiveFriend {
  folder: string;
  sessions: ArchiveSession[];
  sizeBytes?: number;
}

export interface AppSettings {
  bindHost: string;
  port: number;
  logRoot: string;
  configPath: string;
  authEnabled: boolean;
  probeIntervalMs: number;
  probeTimeoutMs: number;
  sshRoute: SshRouteMode;
  vncToolsDir: string;
  vncToolsReady: boolean;
  webrtcToolsDir: string;
  webrtcToolsReady: boolean;
  dc2ToolsDir: string;
  dc2ToolsReady: boolean;
  dc2LabIpv6Host: string;
  dc2LabIpv6Port: number;
  dc2LabZeroTierIp: string;
  dc2LabTailscaleHost: string;
  dc2LabProbePort: number;
  dc2LabHostKeyConfigured: boolean;
  dc2SshUser: string;
  dc2TailscaleAuthKeyConfigured?: boolean;
  dc2TailscaleApiTokenConfigured?: boolean;
  dc2ZerotierApiTokenConfigured?: boolean;
  tunnelPortStart: number;
  tunnelPortEnd: number;
  socks5Enabled: boolean;
  socks5Host: string;
  socks5Port: number;
  zerotierNetworkId: string;
  zerotierConfigured: boolean;
  relayMode: RelayModePref;
  relayEnabled: boolean;
  silentMode: boolean;
}

export interface EnvConfig {
  bindHost: string;
  port: number;
  logRoot: string;
  configPath: string;
  dashboardPin: string;
  sessionSecret: string;
  probeIntervalMs: number;
  probeTimeoutMs: number;
  dashboardPath: string;
  connectivityPath: string;
  vncToolsDir: string;
  webrtcToolsDir: string;
  tunnelPortStart: number;
  tunnelPortEnd: number;
  tunnelIdleMs: number;
  clientDist: string;
  zerotierApiToken: string;
  zerotierNetworkId: string;
  serverToolsPath: string;
  screenshotCacheDir: string;
  ztSocksContainer: string;
  dc2ToolsDir: string;
  dc2RegistryPath: string;
  dc2AuthorizedKeysPath: string;
  dc2LabIpv6Host: string;
  dc2LabIpv6Port: number;
  dc2LabZeroTierIp: string;
  dc2LabTailscaleHost: string;
  dc2LabProbePort: number;
  dc2LabHostKey: string;
  dc2SshUser: string;
  dc2ReversePortStart: number;
}
