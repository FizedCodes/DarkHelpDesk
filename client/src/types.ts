export type SshRouteId = "grokbot" | "lab";
export type SshRouteMode = "auto" | SshRouteId;
export type HostRouteOverride = "inherit" | SshRouteMode;
export type RelayModePref = "auto" | "on" | "off";

export interface RouteEndpoint {
  host: string;
  port: number;
}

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
  routes: {
    lab: RouteEndpoint;
    grokbot: RouteEndpoint | null;
  };
  routeOverride: HostRouteOverride;
  primaryRoute: SshRouteId;
  autoFailover: boolean;
  status?: HostStatus;
}

export interface HostInput {
  name: string;
  hostname: string;
  zerotierIp: string;
  sshUsername: string;
  sshPort: number;
  sshKeyPath: string;
  notes: string;
  routes: {
    lab: RouteEndpoint;
    grokbot: RouteEndpoint | null;
  };
  routeOverride: HostRouteOverride;
  primaryRoute: SshRouteId;
  autoFailover: boolean;
}

export interface JobRecord {
  id: string;
  kind: "scan" | "screenshot" | "action";
  hostId: string;
  hostName: string;
  hostname: string;
  state: "running" | "succeeded" | "failed";
  startedAt: string;
  finishedAt: string | null;
  lines: string[];
  error: string | null;
  archiveRelPath: string | null;
  screenshots: string[];
  result: Record<string, unknown> | null;
}

export interface ArchiveFriend {
  folder: string;
  sessions: Array<{ id: string; files: string[] }>;
}

export interface ActionPreset {
  id: string;
  name: string;
  description: string;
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
  tunnelPortStart: number;
  tunnelPortEnd: number;
  socks5Enabled: boolean;
  socks5Host: string;
  socks5Port: number;
  zerotierNetworkId: string;
  zerotierConfigured: boolean;
  relayMode: RelayModePref;
  relayEnabled: boolean;
}

export interface SystemLoad {
  cpuPercent: number | null;
  ramUsedGb: number | null;
  ramTotalGb: number | null;
  ramPercent: number | null;
  gpuPercent: number | null;
  gpuTempC: number | null;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  sampledAt: string;
}

export function hostToInput(host: FriendHost): HostInput {
  return {
    name: host.name,
    hostname: host.hostname,
    zerotierIp: host.zerotierIp,
    sshUsername: host.sshUsername,
    sshPort: host.sshPort,
    sshKeyPath: host.sshKeyPath,
    notes: host.notes,
    routes: host.routes ?? {
      lab: { host: host.zerotierIp, port: host.sshPort },
      grokbot: null,
    },
    routeOverride: host.routeOverride ?? "inherit",
    primaryRoute: host.primaryRoute ?? "lab",
    autoFailover: host.autoFailover ?? true,
  };
}

export function routeModeLabel(mode: SshRouteMode | HostRouteOverride): string {
  if (mode === "auto") return "Auto (Failover)";
  if (mode === "grokbot") return "Grok Bot";
  if (mode === "lab") return "Lab";
  return "Inherit global";
}

export type ProcessImpact = "high" | "medium" | "low";

export interface ProcessInfo {
  pid: number;
  ppid: number;
  name: string;
  path: string | null;
  folder: string | null;
  pathLabel: string;
  sessionId: number;
  cpuPercent: number | null;
  ramMb: number;
  gpuPercent: number | null;
  ioBytesPerSec: number | null;
  impact: ProcessImpact;
  isSystem: boolean;
  isProtected: boolean;
}

export interface ProcessSnapshot {
  processes: ProcessInfo[];
  gpuAvailable: boolean;
  cores: number;
  sampledAt: string;
  route: SshRouteId;
  routeLabel: string;
}

export interface ZeroTierMember {
  nodeId: string;
  name: string;
  authorized: boolean;
  ipAssignments: string[];
  zerotierIp: string | null;
  online: boolean;
  alreadyAdded: boolean;
}
