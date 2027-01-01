import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { z } from "zod";
import type { EnvConfig } from "./types.js";

const envSchema = z.object({
  BIND_HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3844),
  LOG_ROOT: z.string().min(1).default("./data/logs"),
  CONFIG_PATH: z.string().min(1).default("./config/hosts.json"),
  DASHBOARD_PATH: z.string().min(1).default("./config/dashboard.json"),
  CONNECTIVITY_PATH: z.string().min(1).default("./config/connectivity.json"),
  DASHBOARD_PIN: z.string().default(""),
  DASHBOARD_VIEWER_PIN: z.string().default(""),
  SNAPSHOT_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  SESSION_SECRET: z.string().default(""),
  PROBE_INTERVAL_MS: z.coerce.number().int().min(2000).max(300000).default(15000),
  PROBE_TIMEOUT_MS: z.coerce.number().int().min(200).max(30000).default(2000),
  VNC_TOOLS_DIR: z.string().min(1).default("./tools/vnc"),
  WEBRTC_TOOLS_DIR: z.string().min(1).default("./tools/webrtc"),
  TUNNEL_PORT_START: z.coerce.number().int().min(1024).max(65535).default(18080),
  TUNNEL_PORT_END: z.coerce.number().int().min(1024).max(65535).default(18180),
  TUNNEL_IDLE_MS: z.coerce.number().int().min(15000).max(3_600_000).default(600000),
  ZEROTIER_API_TOKEN: z.string().default(""),
  ZEROTIER_NETWORK_ID: z.string().default(""),
  SERVER_TOOLS_PATH: z.string().min(1).default("./config/server-tools.json"),
  ZT_SOCKS_CONTAINER: z.string().min(1).default("zerotier-socks5"),
  DC2_TOOLS_DIR: z.string().min(1).default("./tools/connectivity"),
  DC2_REGISTRY_PATH: z.string().min(1).default("./config/dc2-registry.json"),
  DC2_AUTHORIZED_KEYS_PATH: z.string().min(1).default("C:/ProgramData/ssh/dhd-dc2_authorized_keys"),
  DC2_LAB_IPV6_HOST: z.string().min(1).default("2600:4040:7cd9:7100::110"),
  DC2_LAB_IPV6_PORT: z.coerce.number().int().min(1).max(65535).default(47822),
  DC2_LAB_ZEROTIER_IP: z.string().default(""),
  DC2_LAB_TAILSCALE_HOST: z.string().min(1).default("lab.mouse-rudd.ts.net"),
  DC2_LAB_PROBE_PORT: z.coerce.number().int().min(1).max(65535).default(3844),
  DC2_LAB_HOST_KEY: z.string().default(""),
  DC2_SSH_USER: z.string().min(1).default("dhd-dc2"),
  DC2_REVERSE_PORT_START: z.coerce.number().int().min(1024).max(65535).default(23000),
});

export function projectRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/server/*.js -> repo root; server/src/*.ts -> repo root
  if (here.endsWith(`${path.sep}dist${path.sep}server`) || here.endsWith("/dist/server")) {
    return path.resolve(here, "../..");
  }
  if (here.endsWith(`${path.sep}server${path.sep}src`) || here.endsWith("/server/src")) {
    return path.resolve(here, "../..");
  }
  return process.cwd();
}

export function loadEnv(overrides: Partial<EnvConfig> = {}, envFile?: string): EnvConfig {
  const root = projectRoot();
  const dotenvPath = envFile ?? path.join(root, ".env");
  if (fs.existsSync(dotenvPath)) {
    dotenv.config({ path: dotenvPath });
  }

  const parsed = envSchema.parse({
    BIND_HOST: process.env.BIND_HOST,
    PORT: process.env.PORT,
    LOG_ROOT: process.env.LOG_ROOT,
    CONFIG_PATH: process.env.CONFIG_PATH,
    DASHBOARD_PATH: process.env.DASHBOARD_PATH,
    CONNECTIVITY_PATH: process.env.CONNECTIVITY_PATH,
    DASHBOARD_PIN: process.env.DASHBOARD_PIN,
    DASHBOARD_VIEWER_PIN: process.env.DASHBOARD_VIEWER_PIN,
    SNAPSHOT_RETENTION_DAYS: process.env.SNAPSHOT_RETENTION_DAYS,
    SESSION_SECRET: process.env.SESSION_SECRET,
    PROBE_INTERVAL_MS: process.env.PROBE_INTERVAL_MS,
    PROBE_TIMEOUT_MS: process.env.PROBE_TIMEOUT_MS,
    VNC_TOOLS_DIR: process.env.VNC_TOOLS_DIR,
    WEBRTC_TOOLS_DIR: process.env.WEBRTC_TOOLS_DIR,
    TUNNEL_PORT_START: process.env.TUNNEL_PORT_START,
    TUNNEL_PORT_END: process.env.TUNNEL_PORT_END,
    TUNNEL_IDLE_MS: process.env.TUNNEL_IDLE_MS,
    ZEROTIER_API_TOKEN: process.env.ZEROTIER_API_TOKEN,
    ZEROTIER_NETWORK_ID: process.env.ZEROTIER_NETWORK_ID,
    SERVER_TOOLS_PATH: process.env.SERVER_TOOLS_PATH,
    ZT_SOCKS_CONTAINER: process.env.ZT_SOCKS_CONTAINER,
    DC2_TOOLS_DIR: process.env.DC2_TOOLS_DIR,
    DC2_REGISTRY_PATH: process.env.DC2_REGISTRY_PATH,
    DC2_LAB_IPV6_HOST: process.env.DC2_LAB_IPV6_HOST,
    DC2_LAB_IPV6_PORT: process.env.DC2_LAB_IPV6_PORT,
    DC2_LAB_ZEROTIER_IP: process.env.DC2_LAB_ZEROTIER_IP,
    DC2_LAB_TAILSCALE_HOST: process.env.DC2_LAB_TAILSCALE_HOST,
    DC2_LAB_PROBE_PORT: process.env.DC2_LAB_PROBE_PORT,
    DC2_LAB_HOST_KEY: process.env.DC2_LAB_HOST_KEY,
    DC2_SSH_USER: process.env.DC2_SSH_USER,
    DC2_REVERSE_PORT_START: process.env.DC2_REVERSE_PORT_START,
  });

  const dashboardPin = overrides.dashboardPin ?? parsed.DASHBOARD_PIN;
  const sessionSecret =
    overrides.sessionSecret ??
    (parsed.SESSION_SECRET || (dashboardPin ? crypto.randomBytes(32).toString("hex") : "darkhelpdesk-dev"));

  const logRoot = path.resolve(root, overrides.logRoot ?? parsed.LOG_ROOT);
  const configPath = path.resolve(root, overrides.configPath ?? parsed.CONFIG_PATH);
  const dashboardPath = path.resolve(
    root,
    overrides.dashboardPath ?? parsed.DASHBOARD_PATH ?? path.join(path.dirname(configPath), "dashboard.json"),
  );
  const connectivityPath = path.resolve(
    root,
    overrides.connectivityPath ?? parsed.CONNECTIVITY_PATH ?? path.join(path.dirname(dashboardPath), "connectivity.json"),
  );
  const clientDist = overrides.clientDist ?? path.join(root, "dist/client");
  const vncToolsDir = path.resolve(root, overrides.vncToolsDir ?? parsed.VNC_TOOLS_DIR);
  const webrtcToolsDir = path.resolve(root, overrides.webrtcToolsDir ?? parsed.WEBRTC_TOOLS_DIR);

  return {
    bindHost: overrides.bindHost ?? parsed.BIND_HOST,
    port: overrides.port ?? parsed.PORT,
    logRoot,
    configPath,
    dashboardPath,
    connectivityPath,
    dashboardPin,
    dashboardViewerPin: overrides.dashboardViewerPin ?? parsed.DASHBOARD_VIEWER_PIN,
    snapshotDir: overrides.snapshotDir ?? path.join(logRoot, "snapshots"),
    snapshotRetentionDays: overrides.snapshotRetentionDays ?? parsed.SNAPSHOT_RETENTION_DAYS,
    sessionSecret,
    probeIntervalMs: overrides.probeIntervalMs ?? parsed.PROBE_INTERVAL_MS,
    probeTimeoutMs: overrides.probeTimeoutMs ?? parsed.PROBE_TIMEOUT_MS,
    vncToolsDir,
    webrtcToolsDir,
    tunnelPortStart: overrides.tunnelPortStart ?? parsed.TUNNEL_PORT_START,
    tunnelPortEnd: overrides.tunnelPortEnd ?? parsed.TUNNEL_PORT_END,
    tunnelIdleMs: overrides.tunnelIdleMs ?? parsed.TUNNEL_IDLE_MS,
    clientDist,
    zerotierApiToken: overrides.zerotierApiToken ?? parsed.ZEROTIER_API_TOKEN,
    zerotierNetworkId: overrides.zerotierNetworkId ?? parsed.ZEROTIER_NETWORK_ID,
    serverToolsPath: path.resolve(root, overrides.serverToolsPath ?? parsed.SERVER_TOOLS_PATH),
    screenshotCacheDir: overrides.screenshotCacheDir ?? path.join(logRoot, ".cache", "screenshots"),
    ztSocksContainer: overrides.ztSocksContainer ?? parsed.ZT_SOCKS_CONTAINER,
    dc2ToolsDir: path.resolve(root, overrides.dc2ToolsDir ?? parsed.DC2_TOOLS_DIR),
    dc2RegistryPath: path.resolve(root, overrides.dc2RegistryPath ?? parsed.DC2_REGISTRY_PATH),
    dc2AuthorizedKeysPath: overrides.dc2AuthorizedKeysPath ?? parsed.DC2_AUTHORIZED_KEYS_PATH,
    dc2LabIpv6Host: overrides.dc2LabIpv6Host ?? parsed.DC2_LAB_IPV6_HOST,
    dc2LabIpv6Port: overrides.dc2LabIpv6Port ?? parsed.DC2_LAB_IPV6_PORT,
    dc2LabZeroTierIp: overrides.dc2LabZeroTierIp ?? parsed.DC2_LAB_ZEROTIER_IP,
    dc2LabTailscaleHost: overrides.dc2LabTailscaleHost ?? parsed.DC2_LAB_TAILSCALE_HOST,
    dc2LabProbePort: overrides.dc2LabProbePort ?? parsed.DC2_LAB_PROBE_PORT,
    dc2LabHostKey: overrides.dc2LabHostKey ?? parsed.DC2_LAB_HOST_KEY,
    dc2SshUser: overrides.dc2SshUser ?? parsed.DC2_SSH_USER,
    dc2ReversePortStart: overrides.dc2ReversePortStart ?? parsed.DC2_REVERSE_PORT_START,
  };
}
