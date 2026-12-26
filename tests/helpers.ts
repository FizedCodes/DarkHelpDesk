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
