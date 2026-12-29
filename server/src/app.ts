import fs from "node:fs";
import path from "node:path";
import cookieParser from "cookie-parser";
import express, { type NextFunction, type Request, type Response } from "express";
import { ZodError } from "zod";
import { ACTION_PRESETS, getPreset } from "./actions/presets.js";
import { startRepairAction } from "./actions/runner.js";
import { readRunFileUpload, startRunFile } from "./actions/run-file.js";
import { AuthService } from "./auth.js";
import type { IncomingMessage } from "node:http";
import { DashboardStore } from "./dashboard/store.js";
import { DEFAULT_MIXER_PREFS, hostViewerPrefsSchema, ViewerPrefsStore, viewerPrefsPathFromDashboard } from "./viewerPrefs.js";
import { startSilentScan } from "./diagnostics/runner.js";
import { ProbeService } from "./hosts/probe.js";
import { HostStore } from "./hosts/store.js";
import { JobStore } from "./jobs.js";
import type { DeviceIdentity } from "./hosts/device.js";
import { ArchiveStore } from "./logs/archive.js";
import { LiveLog } from "./logs/live.js";
import { PathTraversalError } from "./paths.js";
import { registerProcessRoutes } from "./processes/routes.js";
import { startScreenshotCapture } from "./screenshots/capture.js";
import { ScreenshotCache } from "./screenshots/cache.js";
import { parseCaptureMetadata } from "./screenshots/layout.js";
import { DEVICE_QUERY_SCRIPT, parseDeviceOutput } from "./hosts/device.js";
import { execCommand, powershellCommand } from "./ssh/client.js";
import { registerRemoteRoutes, type RemoteServices } from "./remote/routes.js";
import { proxyPreviewHttp, proxyTunnelHttp } from "./remote/proxy.js";
import { SizeScanStore } from "./remote/scan.js";
import { TunnelManager } from "./remote/tunnels.js";
import { inspectVncTools, VncSessionManager } from "./remote/vnc.js";
import { VncProgressStore } from "./remote/vnc-progress.js";
import { inspectWebrtcTools, WebrtcSessionManager } from "./remote/webrtc.js";
import { WebrtcProgressStore } from "./remote/webrtc-progress.js";
import { fetchZeroTierMembers } from "./zerotier/discover.js";
import { RemotePathError } from "./remote/winpath.js";
import { SshGateway } from "./ssh/client.js";
import type { EnvConfig, FriendHost, SshRouteMode } from "./types.js";
import { discoverLan, type LanDiscoveryResult } from "./lanDiscovery.js";
import { noteLanConnection } from "./lanExpiry.js";
import { registerLanRoutes } from "./lanRoutes.js";

export interface AppContext {
  env: EnvConfig;
  hosts: HostStore;
  probes: ProbeService;
  archives: ArchiveStore;
  liveLog: LiveLog;
  jobs: JobStore;
  auth: AuthService;
  dashboard: DashboardStore;
  viewerPrefs: ViewerPrefsStore;
  ssh: SshGateway;
  remote: RemoteServices;
  screenshots: ScreenshotCache;
  deviceCache: Map<string, { at: number; device: DeviceIdentity }>;
  inflight: Map<string, Promise<unknown>>;
  discoverLan: (hosts: FriendHost[]) => Promise<LanDiscoveryResult>;
  onboardExec?: (target: { host: string; port: number; username: string }, script: string) => Promise<{ stdout: string }>;
}

export async function createContext(env: EnvConfig): Promise<AppContext> {
  const hosts = new HostStore(env.configPath);
  await hosts.ensureFile();
  const dashboard = new DashboardStore(env.dashboardPath);
  await dashboard.load();
  const viewerPrefs = new ViewerPrefsStore(viewerPrefsPathFromDashboard(env.dashboardPath));
  await viewerPrefs.load();
  const archives = new ArchiveStore(env.logRoot);
  await archives.ensureRoot();
  const liveLog = new LiveLog(env.logRoot);
  await liveLog.ensure();
  const probes = new ProbeService(env.probeTimeoutMs, env.probeIntervalMs, () => hosts.list(), dashboard);
  const jobs = new JobStore();
  const auth = new AuthService(env.dashboardPin, env.sessionSecret);
  const ssh = new SshGateway(dashboard, env.probeTimeoutMs);
  ssh.setOnConnected((host, conn) => {
    void noteLanConnection(host, conn, hosts);
  });
  probes.setLiveSshCheck((hostId) => ssh.hasLiveConnection(hostId));
  const screenshots = new ScreenshotCache(env.screenshotCacheDir);
  await screenshots.ensure();
  const remote: RemoteServices = {
    vnc: new VncSessionManager(ssh, env.vncToolsDir),
    webrtc: new WebrtcSessionManager(ssh, env.webrtcToolsDir),
    tunnels: new TunnelManager(ssh, env.bindHost, env.tunnelPortStart, env.tunnelPortEnd, env.tunnelIdleMs, (req) =>
      ctxAuthValid(auth, req),
    ),
    scans: new SizeScanStore(),
    vncProgress: new VncProgressStore(),
    webrtcProgress: new WebrtcProgressStore(),
  };
  if (env.zerotierApiToken || env.zerotierNetworkId) {
    const current = dashboard.getZeroTier();
    await dashboard.setZeroTier({
      networkId: current.networkId || env.zerotierNetworkId,
      apiToken: current.apiToken || env.zerotierApiToken,
    });
  }
  const sweep = setInterval(() => auth.sweepExpired(), 10 * 60_000);
  sweep.unref?.();
  return {
    env,
    hosts,
    probes,
    archives,
    liveLog,
    jobs,
    auth,
    dashboard,
    viewerPrefs,
    ssh,
    remote,
    screenshots,
    deviceCache: new Map(),
    inflight: new Map(),
    discoverLan: (known) => discoverLan(known),
  };
}

async function coalesce<T>(ctx: AppContext, key: string, fn: () => Promise<T>): Promise<T> {
  const existing = ctx.inflight.get(key);
  if (existing) return existing as Promise<T>;
  const pending = fn().finally(() => {
    if (ctx.inflight.get(key) === pending) ctx.inflight.delete(key);
  });
  ctx.inflight.set(key, pending);
  return pending;
}

export function createApp(ctx: AppContext): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    if (req.method === "PUT" && req.path.includes("/files/upload")) {
      next();
      return;
    }
    if (req.path.includes("/run-file")) {
      next();
      return;
    }
    if (req.path.includes("/proxy") || req.path.includes("/preview")) {
      next();
      return;
    }
    express.json({ limit: "1mb" })(req, res, next);
  });
  app.use(cookieParser());

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, name: "DarkHelpDesk", authEnabled: ctx.auth.enabled });
  });

  app.get("/api/auth/status", (req, res) => {
    res.json({
      enabled: ctx.auth.enabled,
      authenticated: ctx.auth.isValid(ctx.auth.readToken(req)),
    });
  });

  app.post("/api/auth/login", (req, res) => {
    if (!ctx.auth.enabled) {
      res.json({ ok: true, authenticated: true });
      return;
    }
    const pin = typeof req.body?.pin === "string" ? req.body.pin : "";
    if (!ctx.auth.verifyPin(pin)) {
      res.status(401).json({ error: "Invalid PIN" });
      return;
    }
    const token = ctx.auth.issueSession();
    res.cookie(ctx.auth.cookieName(), token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
    });
    res.json({ ok: true, authenticated: true, token });
  });

  app.post("/api/auth/logout", (req, res) => {
    ctx.auth.revoke(ctx.auth.readToken(req));
    res.clearCookie(ctx.auth.cookieName(), { path: "/" });
    res.json({ ok: true });
  });

  app.use("/api", (req, res, next) => {
    if (req.path === "/health" || req.path.startsWith("/auth/")) {
      next();
      return;
    }
    ctx.auth.middleware(req, res, next);
  });

  app.get("/api/settings", async (_req, res, next) => {
    try {
      const tools = await inspectVncTools(ctx.env.vncToolsDir);
      const webrtcTools = await inspectWebrtcTools(ctx.env.webrtcToolsDir);
      res.json({
        bindHost: ctx.env.bindHost,
        port: ctx.env.port,
        logRoot: ctx.env.logRoot,
        configPath: ctx.env.configPath,
        authEnabled: ctx.auth.enabled,
        probeIntervalMs: ctx.env.probeIntervalMs,
        probeTimeoutMs: ctx.env.probeTimeoutMs,
        sshRoute: ctx.dashboard.getRoute(),
        vncToolsDir: ctx.env.vncToolsDir,
        vncToolsReady: tools.ready,
        webrtcToolsDir: ctx.env.webrtcToolsDir,
        webrtcToolsReady: webrtcTools.ready,
        tunnelPortStart: ctx.env.tunnelPortStart,
        tunnelPortEnd: ctx.env.tunnelPortEnd,
        socks5Enabled: ctx.dashboard.get().socks5Enabled,
        socks5Host: ctx.dashboard.get().socks5Host,
        socks5Port: ctx.dashboard.get().socks5Port,
        zerotierNetworkId: ctx.dashboard.get().zerotierNetworkId,
        zerotierConfigured: Boolean(ctx.dashboard.get().zerotierApiToken),
        relayMode: ctx.dashboard.getRelayMode(),
        relayEnabled: ctx.dashboard.isRelayMode(),
        silentMode: ctx.dashboard.isSilentMode(),
      });
    } catch (err) {
      next(err);
    }
  });

  const writeSilentMode = async (req: { body?: { silentMode?: unknown } }, res: express.Response, next: NextFunction) => {
    try {
      const raw = req.body?.silentMode;
      if (raw !== true && raw !== false) {
        res.status(400).json({ error: "silentMode must be true or false" });
        return;
      }
      const prefs = await ctx.dashboard.setSilentMode(raw);
      res.json({ silentMode: prefs.silentMode });
    } catch (err) {
      next(err);
    }
  };

  app.put("/api/settings", writeSilentMode);
  app.patch("/api/settings", writeSilentMode);
  app.put("/api/settings/silent-mode", writeSilentMode);

  app.put("/api/settings/relay-mode", async (req, res, next) => {
    try {
      const relayMode = req.body?.relayMode as "auto" | "on" | "off" | boolean;
      if (relayMode !== "auto" && relayMode !== "on" && relayMode !== "off" && relayMode !== true && relayMode !== false) {
        res.status(400).json({ error: "relayMode must be on or off" });
        return;
      }
      const normalized = relayMode === true || relayMode === "on" ? "on" : "off";
      const prefs = await ctx.dashboard.setRelayMode(normalized);
      res.json({ relayMode: prefs.relayMode, relayEnabled: ctx.dashboard.isRelayMode() });
    } catch (err) {
      next(err);
    }
  });

  app.put("/api/settings/ssh-route", async (req, res, next) => {
    try {
      const sshRoute = req.body?.sshRoute as SshRouteMode;
      if (sshRoute !== "auto" && sshRoute !== "grokbot" && sshRoute !== "lab") {
        res.status(400).json({ error: "sshRoute must be auto, grokbot, or lab" });
        return;
      }
      const prefs = await ctx.dashboard.setRoute(sshRoute);
      void ctx.probes.probeAll();
      res.json({ sshRoute: prefs.sshRoute, relayMode: prefs.relayMode, relayEnabled: ctx.dashboard.isRelayMode() });
    } catch (err) {
      next(err);
    }
  });

  app.put("/api/settings/socks5", async (req, res, next) => {
    try {
      const enabled = Boolean(req.body?.enabled);
      const host = typeof req.body?.host === "string" && req.body.host.trim() ? req.body.host.trim() : "127.0.0.1";
      const port = Number(req.body?.port ?? 1080);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        res.status(400).json({ error: "socks5Port must be between 1 and 65535" });
        return;
      }
      const prefs = await ctx.dashboard.setSocks5({ enabled, host, port });
      void ctx.probes.probeAll();
      res.json({
        socks5Enabled: prefs.socks5Enabled,
        socks5Host: prefs.socks5Host,
        socks5Port: prefs.socks5Port,
      });
    } catch (err) {
      next(err);
    }
  });

  app.put("/api/settings/zerotier", async (req, res, next) => {
    try {
      const networkId = typeof req.body?.networkId === "string" ? req.body.networkId.trim() : undefined;
      const apiToken = typeof req.body?.apiToken === "string" ? req.body.apiToken.trim() : undefined;
      const clearToken = req.body?.clearToken === true;
      if (clearToken) await ctx.dashboard.clearZeroTierToken();
      const prefs = await ctx.dashboard.setZeroTier({ networkId, apiToken });
      res.json({
        zerotierNetworkId: prefs.zerotierNetworkId,
        zerotierConfigured: Boolean(prefs.zerotierApiToken),
      });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/zerotier/members", async (_req, res, next) => {
    try {
      const zt = ctx.dashboard.getZeroTier();
      if (!zt.networkId.trim() || !zt.apiToken.trim()) {
        res.json({
          configured: false,
          members: [],
          message: "Add your ZeroTier API token and Network ID in Settings to sync members.",
        });
        return;
      }
      const discovery = await fetchZeroTierMembers(zt.networkId, zt.apiToken);
      const hosts = await ctx.hosts.list();
      const known = new Set(hosts.map((host) => host.zerotierIp));
      res.json({
        configured: true,
        networkId: discovery.networkId,
        members: discovery.members.map((member) => ({
          ...member,
          alreadyAdded: member.zerotierIp ? known.has(member.zerotierIp) : false,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts", async (_req, res, next) => {
    try {
      const hosts = await ctx.hosts.list();
      res.json({
        hosts: hosts.map((host) => ({
          ...host,
          status: {
            ...ctx.probes.getStatus(host.id),
            leakWarning: ctx.ssh.leakWarning(host.id) ?? null,
          },
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts", async (req, res, next) => {
    try {
      const host = await ctx.hosts.create(req.body);
      void ctx.probes.probeHost(host);
      res.status(201).json({ host });
    } catch (err) {
      next(err);
    }
  });

  app.put("/api/hosts/:id", async (req, res, next) => {
    try {
      const host = await ctx.hosts.update(req.params.id, req.body);
      void ctx.probes.probeHost(host);
      res.json({ host });
    } catch (err) {
      next(err);
    }
  });

  app.delete("/api/hosts/:id", async (req, res, next) => {
    try {
      await ctx.hosts.remove(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/probe-all", async (_req, res, next) => {
    try {
      const statuses = await ctx.probes.probeAll();
      res.json({ statuses });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/probe", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, req.params.id);
      const status = await ctx.probes.probeHost(host);
      res.json({ status });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/status", async (_req, res, next) => {
    try {
      const hosts = await ctx.hosts.list();
      res.json({
        statuses: hosts.map((host) => ctx.probes.getStatus(host.id)),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/scan", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, req.params.id);
      const { job, done } = startSilentScan(host, ctx.jobs, ctx.archives, ctx.liveLog, ctx.ssh);
      void done;
      res.status(202).json({ job });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/screenshot", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, req.params.id);
      const relay = req.body?.relay === true || req.body?.jpeg === true || (req.body?.relay !== false && ctx.dashboard.isRelayMode());
      const { job, done } = startScreenshotCapture(host, ctx.jobs, ctx.archives, ctx.liveLog, ctx.ssh, {
        jpeg: relay,
        pollMs: relay ? 250 : 400,
      }, ctx.screenshots);
      void done;
      res.status(202).json({ job });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/actions/presets", (_req, res) => {
    res.json({
      presets: ACTION_PRESETS.map(({ id, name, description }) => ({ id, name, description })),
    });
  });

  app.post("/api/hosts/:id/action", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, req.params.id);
      const presetId = typeof req.body?.presetId === "string" ? req.body.presetId : "";
      const custom = typeof req.body?.script === "string" ? req.body.script.trim() : "";
      const preset = presetId ? getPreset(presetId) : undefined;
      if (presetId && !preset) {
        res.status(400).json({ error: "Unknown action preset" });
        return;
      }
      const script = preset?.script ?? custom;
      const title = preset?.name ?? "Custom PowerShell";
      if (!script) {
        res.status(400).json({ error: "Provide a presetId or custom script" });
        return;
      }
      const { job, done } = startRepairAction(host, title, script, ctx.jobs, ctx.liveLog, ctx.ssh, ctx.dashboard.isSilentMode());
      void done;
      res.status(202).json({ job });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/run-file", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, req.params.id);
      const declared = Number(req.headers["content-length"] ?? 0);
      if (Number.isFinite(declared) && declared > 70 * 1024 * 1024) {
        res.status(413).json({ error: "File is larger than 50 MB" });
        return;
      }
      const upload = await readRunFileUpload(req, ctx.dashboard.isSilentMode());
      const { job, done } = startRunFile(host, upload, ctx.jobs, ctx.liveLog, ctx.ssh);
      void done;
      res.status(202).json({ job, silent: upload.silent, filename: upload.filename });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/jobs/:id", (req, res) => {
    const job = ctx.jobs.get(req.params.id);
    if (!job) {
      res.status(404).json({ error: "Job not found" });
      return;
    }
    res.json({ job });
  });

  app.get("/api/jobs/:id/stream", (req, res) => {
    const job = ctx.jobs.get(req.params.id);
    if (!job) {
      res.status(404).json({ error: "Job not found" });
      return;
    }
    openSse(res);
    for (const line of job.lines) {
      writeSse(res, { type: "line", line });
    }
    writeSse(res, { type: "job", job: publicJob(job) });
    if (job.state !== "running") {
      res.end();
      return;
    }
    const unsubscribe = ctx.jobs.subscribe(job.id, (next, line) => {
      if (line) writeSse(res, { type: "line", line });
      writeSse(res, { type: "job", job: publicJob(next) });
      if (next.state !== "running") {
        unsubscribe();
        res.end();
      }
    });
    req.on("close", unsubscribe);
  });

  app.get("/api/logs/live", async (req, res, next) => {
    try {
      const filter = typeof req.query.q === "string" ? req.query.q.toLowerCase() : "";
      const text = await ctx.liveLog.readTail();
      const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
      const filtered = filter ? lines.filter((line) => line.toLowerCase().includes(filter)) : lines;
      res.json({ lines: filtered, path: ctx.liveLog.filePath() });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/logs/live/stream", async (req, res, next) => {
    try {
      openSse(res);
      const filter = typeof req.query.q === "string" ? req.query.q.toLowerCase() : "";
      const tail = await ctx.liveLog.readTail();
      for (const line of tail.split(/\r?\n/)) {
        if (!line) continue;
        if (filter && !line.toLowerCase().includes(filter)) continue;
        writeSse(res, { type: "line", line });
      }
      const unsubscribe = ctx.liveLog.subscribe((chunk) => {
        for (const line of chunk.split(/\r?\n/)) {
          if (!line) continue;
          if (filter && !line.toLowerCase().includes(filter)) continue;
          writeSse(res, { type: "line", line });
        }
      });
      const heartbeat = setInterval(() => {
        res.write(": ping\n\n");
      }, 15000);
      req.on("close", () => {
        unsubscribe();
        clearInterval(heartbeat);
      });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/archives", async (_req, res, next) => {
    try {
      const listed = await ctx.archives.listWithUsage();
      res.json({ friends: listed.friends, logRoot: ctx.env.logRoot, usedBytes: listed.usedBytes });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/archives/delete", async (req, res, next) => {
    try {
      const paths = Array.isArray(req.body?.paths) ? req.body.paths.map((item: unknown) => String(item)) : [];
      res.json(await ctx.archives.deletePaths(paths));
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/archives/delete-old", async (req, res, next) => {
    try {
      const folder = typeof req.body?.folder === "string" && req.body.folder.trim() ? req.body.folder.trim() : undefined;
      const olderThanDays = req.body?.olderThanDays == null ? undefined : Number(req.body.olderThanDays);
      const keepLatest = req.body?.keepLatest == null ? undefined : Number(req.body.keepLatest);
      res.json(await ctx.archives.deleteOld({ folder, olderThanDays, keepLatest }));
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/archives/delete-all", async (req, res, next) => {
    try {
      const folder = typeof req.body?.folder === "string" && req.body.folder.trim() ? req.body.folder.trim() : undefined;
      res.json(await ctx.archives.deleteAll(folder));
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/archives/file", async (req, res, next) => {
    try {
      const rel = typeof req.query.path === "string" ? req.query.path : "";
      const kind = ctx.archives.fileKind(rel);
      if (kind === "image") {
        const abs = ctx.archives.resolve(rel);
        res.sendFile(abs);
        return;
      }
      const text = await ctx.archives.readText(rel);
      res.json({ path: rel, text });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/archives/raw", (req, res, next) => {
    try {
      const rel = typeof req.query.path === "string" ? req.query.path : "";
      const abs = ctx.archives.resolve(rel);
      res.sendFile(abs);
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/viewer-prefs", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const prefs = await ctx.viewerPrefs.getHost(host.id);
      res.json({
        prefs,
        defaults: { mixer: DEFAULT_MIXER_PREFS, splitRatio: 0.5, fitMode: "window" },
      });
    } catch (err) {
      next(err);
    }
  });

  app.put("/api/hosts/:id/viewer-prefs", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const patch = hostViewerPrefsSchema.parse(req.body ?? {});
      const prefs = await ctx.viewerPrefs.setHost(host.id, patch);
      res.json({ prefs });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/device", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, req.params.id);
      const cached = ctx.deviceCache.get(host.id);
      const fresh = req.query.fresh === "1" || req.query.fresh === "true";
      if (!fresh && cached && Date.now() - cached.at < 60_000) {
        ctx.probes.noteLockState(host.id, cached.device.locked);
        res.json({ device: cached.device });
        return;
      }
      const device = await coalesce(ctx, `device:${host.id}`, () =>
        ctx.ssh.withSsh(
          host,
          async (conn) => {
            const output = await execCommand(conn, powershellCommand(DEVICE_QUERY_SCRIPT), { timeoutMs: 20_000 });
            return parseDeviceOutput(output.stdout);
          },
          { dedupeKey: "device" },
        ),
      );
      ctx.deviceCache.set(host.id, { at: Date.now(), device });
      ctx.probes.noteLockState(host.id, device.locked);
      res.json({ device });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/screenshots/cache", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, req.params.id);
      res.json(await ctx.screenshots.read(host.id));
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/screenshots/cache/:slot/:file", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, req.params.id);
      const slot = req.params.slot === "previous" ? "previous" : "latest";
      const file = String(req.params.file);
      ctx.screenshots.resolveFile(host.id, slot, file);
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(file, { root: ctx.screenshots.slotDir(host.id, slot), dotfiles: "allow" });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/archives/session", async (req, res, next) => {
    try {
      const folder = typeof req.query.folder === "string" ? req.query.folder : "";
      const session = typeof req.query.session === "string" ? req.query.session : "";
      const rel = `${folder}/${session}/monitors.json`;
      try {
        const text = await ctx.archives.readText(rel);
        res.json({ metadata: parseCaptureMetadata(text), path: rel });
      } catch {
        res.json({ metadata: null, path: rel });
      }
    } catch (err) {
      next(err);
    }
  });

  registerRemoteRoutes(app, ctx, ctx.remote);
  registerProcessRoutes(app, ctx);
  registerLanRoutes(app, ctx);

  app.use("/api/tunnels/:id/proxy", (req, res, next) => {
    void proxyTunnelHttp(ctx.remote.tunnels, String(req.params.id), req, res).catch(next);
  });
  app.use("/api/tunnels/:id/preview", (req, res, next) => {
    void proxyPreviewHttp(ctx.remote.tunnels, String(req.params.id), req, res).catch(next);
  });

  if (fs.existsSync(ctx.env.clientDist)) {
    app.use(express.static(ctx.env.clientDist));
    app.use((req, res, next) => {
      if (req.method !== "GET" || req.path.startsWith("/api") || req.path.startsWith("/ws")) {
        next();
        return;
      }
      res.sendFile(path.join(ctx.env.clientDist, "index.html"));
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      res.status(400).json({ error: "Validation failed", details: err.flatten() });
      return;
    }
    if (err instanceof PathTraversalError || err instanceof RemotePathError) {
      res.status(400).json({ error: err.message });
      return;
    }
    const status = typeof err === "object" && err && "status" in err ? Number((err as { status: number }).status) : 500;
    const message = err instanceof Error ? err.message : "Internal server error";
    if (status >= 500) {
      console.error(err);
    }
    res.status(Number.isFinite(status) && status >= 400 ? status : 500).json({ error: message });
  });

  return app;
}

async function requireHost(ctx: AppContext, id: string) {
  const host = await ctx.hosts.get(id);
  if (!host) {
    throw Object.assign(new Error("Host not found"), { status: 404 });
  }
  return host;
}

function openSse(res: Response): void {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
}

function writeSse(res: Response, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function publicJob<T extends { lines: string[] }>(job: T): Omit<T, "lines"> {
  const { lines: _lines, ...rest } = job;
  return rest;
}

function ctxAuthValid(auth: AuthService, req: IncomingMessage): boolean {
  if (!auth.enabled) return true;
  const header = req.headers.authorization;
  if (typeof header === "string" && header.toLowerCase().startsWith("bearer ")) {
    return auth.isValid(header.slice(7).trim());
  }
  const cookie = req.headers.cookie ?? "";
  const match = cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("dhd_session="));
  return auth.isValid(match ? decodeURIComponent(match.slice("dhd_session=".length)) : undefined);
}
