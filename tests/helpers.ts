import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApp, createContext, type AppContext } from "../server/src/app.js";
import type { EnvConfig } from "../server/src/types.js";

export async function makeTempEnv(overrides: Partial<EnvConfig> = {}): Promise<{
  dir: string;
  env: EnvConfig;
  ctx: AppContext;
  app: ReturnType<typeof createApp>;
}> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dhd-"));
  const env: EnvConfig = {
    bindHost: "127.0.0.1",
    port: 3844,
    logRoot: path.join(dir, "logs"),
    configPath: path.join(dir, "hosts.json"),
    dashboardPin: "",
    sessionSecret: "test-secret",
    probeIntervalMs: 60000,
    probeTimeoutMs: 200,
    dashboardPath: path.join(dir, "dashboard.json"),
    connectivityPath: path.join(dir, "connectivity.json"),
    vncToolsDir: path.join(dir, "vnc"),
    webrtcToolsDir: path.join(dir, "webrtc"),
    tunnelPortStart: 18080,
    tunnelPortEnd: 18180,
    tunnelIdleMs: 600000,
    clientDist: path.join(dir, "missing-client"),
    zerotierApiToken: "",
    zerotierNetworkId: "",
    serverToolsPath: path.join(dir, "server-tools.json"),
    screenshotCacheDir: path.join(dir, "logs", ".cache", "screenshots"),
    ztSocksContainer: "zerotier-socks5",
    dc2ToolsDir: path.join(dir, "dc2"),
    dc2RegistryPath: path.join(dir, "dc2-registry.json"),
    dc2AuthorizedKeysPath: path.join(dir, "dhd-dc2_authorized_keys"),
    dc2LabIpv6Host: "2600:4040:7cd9:7100::110",
    dc2LabIpv6Port: 47822,
    dc2LabZeroTierIp: "10.241.0.2",
    dc2LabTailscaleHost: "lab.mouse-rudd.ts.net",
    dc2LabProbePort: 3844,
    dc2LabHostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly000000000000 lab",
    dc2SshUser: "dhd-dc2",
    dc2ReversePortStart: 23000,
    ...overrides,
  };
  const ctx = await createContext(env);
  const app = createApp(ctx);
  return { dir, env, ctx, app };
}

export const sampleHost = {
  name: "Alex",
  hostname: "ALEX-PC",
  zerotierIp: "10.241.0.10",
  sshUsername: "alex",
  sshPort: 22,
  sshKeyPath: "C:\\Lab\\keys\\alex_ed25519",
  notes: "test host",
};
