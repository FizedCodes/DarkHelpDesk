export type SshRouteId = "grokbot" | "lab";
export type SshRouteMode = "auto" | SshRouteId;
export type HostRouteOverride = "inherit" | SshRouteMode;
export type RelayModePref = "on" | "off";
export type ConnectionMode = "zerotier" | "lan" | "tailscale" | "ipv6";

export interface RouteEndpoint {
  host: string;
  port: number;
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
  status?: HostStatus;
  dc2?: {
    provisioned: boolean;
    reverseSshPort: number | null;
    ipv4ReverseSshPort?: number | null;
    lastBundleAt: string | null;
    mesh?: "up" | "down" | null;
    ipv6Tunnel?: "up" | "down" | "unavailable" | null;
    ipv4Tunnel?: "up" | "down" | null;
    legs?: { lan?: boolean; tailscale?: boolean; zerotier?: boolean; ipv6Tunnel?: boolean; ipv4Tunnel?: boolean } | null;
    sessionPath?: "mesh" | "ipv6" | "ipv4" | "none" | null;
    lastSeen?: string | null;
    zerotierPending?: boolean;
    enrollmentPending?: boolean;
  };
}

export interface HostInput {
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

export interface JobRecord {
  id: string;
  kind: "scan" | "screenshot" | "action" | "run-file";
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
  sizeBytes?: number;
  sessions: Array<{
    id: string;
    files: string[];
    empty?: boolean;
    failed?: boolean;
    screenshots?: string[];
    sizeBytes?: number;
    date?: string;
  }>;
}

export interface MonitorLayout {
  id: string;
  name: string;
  file: string;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
  position: string;
}

export interface CaptureMetadata {
  capturedAt: string;
  monitors: MonitorLayout[];
}

export interface CachedCapture {
  capturedAt: string;
  files: string[];
  metadata: CaptureMetadata | null;
}

export interface DeviceIdentity {
  kind: "Laptop" | "Desktop" | "Unknown";
  chassisTypes: number[];
  battery: {
    present: boolean;
    percent: number | null;
    charging: boolean | null;
    pluggedIn: boolean | null;
    status: string | null;
  };
  locked: boolean | null;
  lidClosed: boolean | null;
  displayOff: boolean | null;
  sampledAt: string;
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
  dc2EnrollmentExpiresAt?: string;
  dc2EnrollmentTokenDays?: number;
  dc2EnrollmentRequireApproval?: boolean;
  dc2EnrollmentTokenConfigured?: boolean;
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
  snapshotRetentionDays?: number;
}

export type DashboardRole = "admin" | "operator" | "viewer";
export type CaptureDisplayState = "Running" | "Stopped" | "Offline" | "Stale/Unknown";
export interface CaptureJob {
  id: string; device_id: string; desired_state: "running" | "stopped";
  interval_seconds: number; requested_by: string; created_at: string; updated_at: string;
}
export interface SnapshotRecord {
  id: string; device_id: string; capture_job_id: string; captured_at: string; received_at: string;
  sequence: number; width: number; height: number; bytes: number; file: string;
}
export interface CaptureView {
  job: CaptureJob | null; status: CaptureDisplayState; lastHeartbeatAt: string | null;
  lastAckAt: string | null; ackedState: string | null; agentEnrolled: boolean;
  latest: SnapshotRecord | null; retentionDays: number; role?: DashboardRole;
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
  batteryPercent?: number | null;
  batteryCharging?: boolean | null;
  batteryPluggedIn?: boolean | null;
  deviceKind?: "Laptop" | "Desktop" | "Unknown";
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
    connectionMode: host.connectionMode,
    machineId: host.machineId,
    lanExpiryDays: host.lanExpiryDays,
    lastConnectedAt: host.lastConnectedAt,
    routes: host.routes ?? {
      lab: { host: host.zerotierIp, port: host.sshPort },
      grokbot: null,
    },
    routeOverride: host.routeOverride ?? "inherit",
    primaryRoute: host.primaryRoute ?? "lab",
    autoFailover: host.autoFailover ?? true,
    hidden: host.hidden ?? false,
  };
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
