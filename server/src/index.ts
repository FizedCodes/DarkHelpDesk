import http from "node:http";
import { createApp, createContext } from "./app.js";
import { attachConsoleServer, createConsoleWss, upgradeConsole } from "./console.js";
import { loadEnv } from "./env.js";
import { attachVncBridge, createVncWss, upgradeVnc } from "./remote/bridge.js";
import { attachWebrtcBridge, createWebrtcWss, upgradeWebrtc } from "./remote/webrtc-bridge.js";
import { proxyPreviewUpgrade, proxyTunnelUpgrade } from "./remote/proxy.js";
import { installServerLogging } from "./logs/serverLog.js";
import path from "node:path";
import { enrollHost, type EnrollmentRequest } from "./dc2/enroll.js";
import { listenEnrollOnly, type EnrollListener } from "./dc2/enroll-listener.js";
import { readLabHostPublicKey, readLabHostPublicKeys } from "./dc2/hostkey.js";

async function main(): Promise<void> {
  installServerLogging();
  const env = loadEnv();
  const ctx = await createContext(env);
  const app = createApp(ctx);
  const server = http.createServer(app);
  const consoleWss = createConsoleWss();
  const vncWss = createVncWss();
  const webrtcWss = createWebrtcWss();
  attachConsoleServer(consoleWss, ctx.hosts, ctx.auth, ctx.liveLog, ctx.ssh);
  attachVncBridge(vncWss, ctx.auth, ctx.remote.vnc);
  attachWebrtcBridge(webrtcWss, ctx.auth, ctx.remote.webrtc);

  server.on("upgrade", (req, socket, head) => {
    const url = req.url ?? "";
    if (url.startsWith("/ws/console")) {
      upgradeConsole(consoleWss, req, socket, head);
      return;
    }
    if (url.startsWith("/ws/vnc")) {
      upgradeVnc(vncWss, req, socket, head);
      return;
    }
    if (url.startsWith("/ws/webrtc")) {
      upgradeWebrtc(webrtcWss, req, socket, head);
      return;
    }
    const proxyMatch = url.match(/^\/api\/tunnels\/([^/]+)\/(proxy|preview)/);
    if (proxyMatch) {
      const token = readUpgradeToken(req);
      if (!ctx.auth.isValid(token)) {
        socket.destroy();
        return;
      }
      const tunnelId = decodeURIComponent(proxyMatch[1]);
      const upgrade = proxyMatch[2] === "preview" ? proxyPreviewUpgrade : proxyTunnelUpgrade;
      void upgrade(ctx.remote.tunnels, tunnelId, req, socket, head).catch(() => {
        socket.destroy();
      });
      return;
    }
    socket.destroy();
  });

  ctx.probes.start();
  const enrollListeners: EnrollListener[] = [];
  const enrollSettings = ctx.connectivity.get();
  if (enrollSettings.enrollListenerEnabled) {
    const enroll = async (body: EnrollmentRequest, ip: string) => {
      const settings = ctx.connectivity.get();
      const labHostKeys = await readLabHostPublicKeys(settings.labHostKey || env.dc2LabHostKey);
      const labHostKey = labHostKeys[0] || settings.labHostKey || (await readLabHostPublicKey(env.dc2LabHostKey));
      return enrollHost({
        body,
        ip,
        hosts: ctx.hosts,
        registry: ctx.dc2,
        connectivity: ctx.connectivity,
        bundleSettings: { ...settings, labHostKey, labHostKeys },
        logPath: path.join(env.logRoot, "enrollment.log"),
        authorizedKeysPath: env.dc2AuthorizedKeysPath,
        registryDir: path.dirname(env.dc2RegistryPath),
      });
    };
    for (const address of [enrollSettings.enrollLanAddress, enrollSettings.enrollZeroTierAddress || enrollSettings.labZeroTierIp || "10.241.72.0"]) {
      if (!address) continue;
      try {
        const listener = await listenEnrollOnly({ address, port: enrollSettings.enrollListenerPort, enroll });
        enrollListeners.push(listener);
        console.log(`DHD enroll-only listener on http://${address}:${listener.port}`);
      } catch (err) {
        console.error(`[enroll-listener] ${address}:`, err instanceof Error ? err.message : err);
      }
    }
  }

  const shutdown = async () => {
    ctx.probes.stop();
    ctx.ssh.closePool();
    await ctx.remote.vnc.stopAll();
    await ctx.remote.webrtc.stopAll();
    await ctx.remote.tunnels.closeAll();
    server.close();
    for (const listener of enrollListeners) void listener.close();
  };
  // A single failed remote session must never take the whole helpdesk down.
  process.on("unhandledRejection", (reason) => {
    console.error("[server] unhandled rejection:", reason instanceof Error ? reason.message : reason);
  });
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  server.listen(env.port, env.bindHost, () => {
    console.log(`DarkHelpDesk listening on http://${env.bindHost}:${env.port}`);
    console.log(`LOG_ROOT=${env.logRoot}`);
    console.log(`CONFIG_PATH=${env.configPath}`);
    if (ctx.auth.enabled) {
      console.log("Dashboard PIN auth is enabled");
    }
  });
}

function readUpgradeToken(req: { headers: { cookie?: string }; url?: string }): string | undefined {
  const url = new URL(req.url ?? "/", "http://localhost");
  const queryToken = url.searchParams.get("token");
  if (queryToken) return queryToken;
  const cookie = req.headers.cookie ?? "";
  const match = cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("dhd_session="));
  return match ? decodeURIComponent(match.slice("dhd_session=".length)) : undefined;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
