import type { Express } from "express";
import type { AppContext } from "../app.js";
import { execCommand, execStream, powershellCommand } from "../ssh/client.js";
import { runNetworkCheck } from "./network.js";
import { bloatCheckScript, folderScanScript, parseScanLine, parseScanProgress, scanCommand, type SizeScanStore } from "./scan.js";
import {
  listingPayload,
  MAX_TRANSFER_BYTES,
  sftpDelete,
  sftpList,
  sftpMkdir,
  sftpPipeFile,
  sftpRename,
  sftpStat,
  sftpWriteFromStream,
  withSftp,
} from "./sftp.js";
import { parsePlacesOutput, PLACES_SCRIPT } from "./places.js";
import { GATEWAY_SCRIPT, type TunnelManager } from "./tunnels.js";
import { inspectVncTools, queryRemoteMonitors, type VncSessionManager } from "./vnc.js";
import type { VncProgressStore } from "./vnc-progress.js";
import { inspectWebrtcTools, type WebrtcSessionManager } from "./webrtc.js";
import { sendStreamerControl } from "./webrtc-bridge.js";
import type { WebrtcProgressStore } from "./webrtc-progress.js";
import { joinRemotePath, normalizeRemotePath } from "./winpath.js";

export interface RemoteServices {
  vnc: VncSessionManager;
  webrtc: WebrtcSessionManager;
  tunnels: TunnelManager;
  scans: SizeScanStore;
  vncProgress: VncProgressStore;
  webrtcProgress: WebrtcProgressStore;
}

export function registerRemoteRoutes(app: Express, ctx: AppContext, remote: RemoteServices): void {
  app.get("/api/vnc/tools", async (_req, res, next) => {
    try {
      res.json(await inspectVncTools(ctx.env.vncToolsDir));
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/vnc/start", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const wantsProgress = req.query.progress === "1" || req.body?.progress === true;
      if (!wantsProgress) {
        const session = await remote.vnc.start(host);
        res.status(201).json({
          sessionId: session.id,
          password: session.password,
          monitors: session.monitors,
          startedAt: session.startedAt,
        });
        return;
      }
      const tools = await inspectVncTools(ctx.env.vncToolsDir);
      if (!tools.ready) {
        res.status(409).json({ error: tools.hint });
        return;
      }
      const progress = remote.vncProgress.create(host.id);
      res.status(202).json({ progress });
      void remote.vnc
        .start(host, (stage, extra) => remote.vncProgress.stage(progress.id, stage, extra?.label))
        .then((session) => {
          remote.vncProgress.stage(progress.id, "tunnel");
          remote.vncProgress.succeed(progress.id, {
            sessionId: session.id,
            password: session.password,
            monitors: session.monitors,
          });
          ctx.probes.noteReachable(host.id);
        })
        .catch((err: unknown) => {
          remote.vncProgress.fail(progress.id, err instanceof Error ? err.message : String(err));
        });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/vnc/progress/:id", (req, res) => {
    const progress = remote.vncProgress.get(String(req.params.id));
    if (!progress) {
      res.status(404).json({ error: "VNC progress not found" });
      return;
    }
    res.json({ progress: publicVncProgress(progress) });
  });

  app.get("/api/vnc/progress/:id/stream", (req, res) => {
    const progress = remote.vncProgress.get(String(req.params.id));
    if (!progress) {
      res.status(404).json({ error: "VNC progress not found" });
      return;
    }
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify({ progress: publicVncProgress(progress) })}\n\n`);
    if (progress.status !== "running") {
      res.end();
      return;
    }
    const unsubscribe = remote.vncProgress.subscribe(progress.id, (next) => {
      res.write(`data: ${JSON.stringify({ progress: publicVncProgress(next) })}\n\n`);
      if (next.status !== "running") {
        unsubscribe();
        res.end();
      }
    });
    req.on("close", unsubscribe);
  });

  app.post("/api/hosts/:id/vnc/cache/clear", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      await remote.vnc.clearCache(host);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/vnc/stop", async (req, res, next) => {
    try {
      const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId : "";
      if (sessionId) await remote.vnc.stop(sessionId);
      else await remote.vnc.stopHost(String(req.params.id));
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/webrtc/tools", async (_req, res, next) => {
    try {
      const tools = await inspectWebrtcTools(ctx.env.webrtcToolsDir);
      const sha256 = tools.binary ? await remote.webrtc.labBinaryHash() : null;
      const { readFeatureFlags } = await import("./feature-flags.js");
      res.json({ ...tools, sha256, shortHash: sha256 ? sha256.slice(0, 12) : null, featureFlags: readFeatureFlags() });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/webrtc/start", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const tools = await inspectWebrtcTools(ctx.env.webrtcToolsDir);
      if (!tools.ready) {
        res.status(409).json({ error: tools.hint, fallback: "vnc" });
        return;
      }
      const progress = remote.webrtcProgress.create(host.id);
      res.status(202).json({ progress });
      const lowData = req.body?.lowData === true || ctx.dashboard.isRelayMode();
      const { readFeatureFlags, readFeatureFlagsFromUnknown } = await import("./feature-flags.js");
      const flags = readFeatureFlagsFromUnknown(req.body?.flags, readFeatureFlags());
      void remote.webrtc
        .start(host, (stage, extra) => remote.webrtcProgress.stage(progress.id, stage, extra?.label), lowData, flags)
        .then((session) => {
          remote.webrtcProgress.stage(progress.id, "tunnel");
          remote.webrtcProgress.succeed(progress.id, { sessionId: session.id, monitors: session.monitors });
          ctx.probes.noteReachable(host.id);
        })
        .catch((err: unknown) => {
          remote.webrtcProgress.fail(progress.id, err instanceof Error ? err.message : String(err));
        });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/webrtc/progress/:id/stream", (req, res) => {
    const progress = remote.webrtcProgress.get(String(req.params.id));
    if (!progress) {
      res.status(404).json({ error: "WebRTC progress not found" });
      return;
    }
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify({ progress })}\n\n`);
    if (progress.status !== "running") {
      res.end();
      return;
    }
    const unsubscribe = remote.webrtcProgress.subscribe(progress.id, (next) => {
      res.write(`data: ${JSON.stringify({ progress: next })}\n\n`);
      if (next.status !== "running") {
        unsubscribe();
        res.end();
      }
    });
    req.on("close", unsubscribe);
  });

  app.post("/api/hosts/:id/webrtc/stop", async (req, res, next) => {
    try {
      const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId : "";
      if (sessionId) await remote.webrtc.stop(sessionId);
      else await remote.webrtc.stopHost(String(req.params.id));
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/encoder-blacklist/reset", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const session = remote.webrtc.sessionForHost(host.id);
      if (!session || !sendStreamerControl(session.id, { type: "reset-encoder-blacklist" })) {
        res.status(409).json({ error: "No live Remote Desktop session" });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/webrtc/cache/clear", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      await remote.webrtc.clearCache(host);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/vnc/monitors", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const live = remote.webrtc.sessionForHost(host.id);
      if (live?.monitors?.length) {
        res.json({ monitors: live.monitors, source: "streamer" });
        return;
      }
      const monitors = await ctx.ssh.withSsh(host, (conn) => queryRemoteMonitors(conn, { host, ssh: ctx.ssh }), { priority: true });
      res.json({ monitors });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/files", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const remotePath = normalizeRemotePath(typeof req.query.path === "string" ? req.query.path : "C:\\");
      const entries = await ctx.ssh.withSsh(host, (conn) => withSftp(conn, (sftp) => sftpList(sftp, remotePath)), {
        dedupeKey: `files:${remotePath}`,
      });
      res.json(listingPayload(remotePath, entries));
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/files/places", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const fallback = {
        pins: [
          { label: "Desktop", path: `C:\\Users\\${host.sshUsername}\\Desktop` },
          { label: "Downloads", path: `C:\\Users\\${host.sshUsername}\\Downloads` },
          { label: "Documents", path: `C:\\Users\\${host.sshUsername}\\Documents` },
          { label: "AppData\\Local", path: `C:\\Users\\${host.sshUsername}\\AppData\\Local` },
          { label: "Temp", path: "C:\\Windows\\Temp" },
          { label: "C:\\ProgramData", path: "C:\\ProgramData" },
        ],
        drives: [{ path: "C:\\", freeBytes: 0, totalBytes: 0, description: "Local Disk" }],
      };
      try {
        const places = await ctx.ssh.withSsh(host, async (conn) => {
          const result = await execCommand(conn, powershellCommand(PLACES_SCRIPT), { timeoutMs: 20_000 });
          return parsePlacesOutput(result.stdout);
        }, { dedupeKey: "places" });
        res.json({
          pins: places.pins.length > 0 ? places.pins : fallback.pins,
          drives: places.drives.length > 0 ? places.drives : fallback.drives,
        });
      } catch {
        res.json(fallback);
      }
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/files/pins", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const fallback = {
        "C:\\": "C:\\",
        Desktop: `C:\\Users\\${host.sshUsername}\\Desktop`,
        Downloads: `C:\\Users\\${host.sshUsername}\\Downloads`,
        "AppData\\Local": `C:\\Users\\${host.sshUsername}\\AppData\\Local`,
        Temp: "C:\\Windows\\Temp",
        "C:\\ProgramData": "C:\\ProgramData",
      };
      try {
        const pins = await ctx.ssh.withSsh(host, async (conn) => {
          const result = await execCommand(
            conn,
            powershellCommand(`
Write-Output ("Desktop=" + [Environment]::GetFolderPath('Desktop'))
Write-Output ("Downloads=" + (Join-Path $env:USERPROFILE 'Downloads'))
Write-Output ("AppDataLocal=" + $env:LOCALAPPDATA)
Write-Output ("Temp=" + $env:TEMP)
Write-Output 'ProgramData=C:\\ProgramData'
Write-Output 'Root=C:\\'
`),
            { timeoutMs: 20_000 },
          );
          const map: Record<string, string> = { ...fallback };
          for (const line of result.stdout.split(/\r?\n/)) {
            const [key, ...rest] = line.split("=");
            const value = rest.join("=").trim();
            if (!key || !value) continue;
            if (key === "Root") map["C:\\"] = value;
            if (key === "Desktop") map.Desktop = value;
            if (key === "Downloads") map.Downloads = value;
            if (key === "AppDataLocal") map["AppData\\Local"] = value;
            if (key === "Temp") map.Temp = value;
            if (key === "ProgramData") map["C:\\ProgramData"] = value;
          }
          return map;
        });
        res.json({ pins });
      } catch {
        res.json({ pins: fallback });
      }
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/files/download", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const remotePath = normalizeRemotePath(String(req.query.path ?? ""));
      await ctx.ssh.withSsh(host, (conn) =>
        withSftp(conn, async (sftp) => {
          const stat = await sftpStat(sftp, remotePath);
          if (stat.isDirectory) {
            throw Object.assign(new Error("Cannot download a folder"), { status: 400 });
          }
          if (stat.size > MAX_TRANSFER_BYTES) {
            throw Object.assign(new Error(`Remote file is larger than ${MAX_TRANSFER_BYTES} bytes`), { status: 413 });
          }
          res.setHeader("Content-Type", "application/octet-stream");
          res.setHeader("Content-Disposition", `attachment; filename="${remotePath.split("\\").pop()}"`);
          res.setHeader("Content-Length", String(stat.size));
          await sftpPipeFile(sftp, remotePath, res);
        }),
        { priority: true },
      );
    } catch (err) {
      next(err);
    }
  });

  app.put("/api/hosts/:id/files/upload", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const remotePath = normalizeRemotePath(String(req.query.path ?? ""));
      const declared = Number(req.headers["content-length"] ?? 0);
      if (Number.isFinite(declared) && declared > MAX_TRANSFER_BYTES) {
        res.status(413).json({ error: `File is larger than ${MAX_TRANSFER_BYTES} bytes` });
        return;
      }
      const bytes = await ctx.ssh.withSsh(host, (conn) =>
        withSftp(conn, (sftp) => sftpWriteFromStream(sftp, remotePath, req, MAX_TRANSFER_BYTES)),
        { priority: true },
      );
      res.json({ ok: true, path: remotePath, bytes });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/files/rename", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const fromPath = normalizeRemotePath(String(req.body?.from ?? ""));
      const toName = String(req.body?.toName ?? "");
      const parent = fromPath.slice(0, fromPath.lastIndexOf("\\")) || fromPath;
      const toPath = joinRemotePath(parent.endsWith(":") ? `${parent}\\` : parent, toName);
      await ctx.ssh.withSsh(host, (conn) => withSftp(conn, (sftp) => sftpRename(sftp, fromPath, toPath)), { priority: true });
      res.json({ ok: true, path: toPath });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/files/delete", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const remotePath = normalizeRemotePath(String(req.body?.path ?? ""));
      await ctx.ssh.withSsh(host, (conn) =>
        withSftp(conn, async (sftp) => {
          const stat = await sftpStat(sftp, remotePath);
          await sftpDelete(sftp, remotePath, stat.isDirectory);
        }),
        { priority: true },
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/files/mkdir", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const remotePath = normalizeRemotePath(String(req.body?.path ?? ""));
      await ctx.ssh.withSsh(host, (conn) => withSftp(conn, (sftp) => sftpMkdir(sftp, remotePath)), { priority: true });
      res.json({ ok: true, path: remotePath });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/files/scan", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const remotePath = normalizeRemotePath(String(req.body?.path ?? "C:\\"));
      const scan = remote.scans.create(host.id, remotePath);
      void runScan(ctx, remote, host.id, scan.id, folderScanScript(remotePath), remotePath);
      res.status(202).json({ scan });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/files/bloat", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const scan = remote.scans.create(host.id, "bloat");
      void runScan(ctx, remote, host.id, scan.id, bloatCheckScript(), "bloat");
      res.status(202).json({ scan });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/files/scan/:id", (req, res) => {
    const scan = remote.scans.get(String(req.params.id));
    if (!scan) {
      res.status(404).json({ error: "Scan not found" });
      return;
    }
    res.json({ scan });
  });

  app.get("/api/files/scan/:id/stream", (req, res) => {
    const scan = remote.scans.get(String(req.params.id));
    if (!scan) {
      res.status(404).json({ error: "Scan not found" });
      return;
    }
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify({ scan })}\n\n`);
    if (scan.status !== "running") {
      res.end();
      return;
    }
    const unsubscribe = remote.scans.subscribe(scan.id, (next) => {
      res.write(`data: ${JSON.stringify({ scan: next })}\n\n`);
      if (next.status !== "running") {
        unsubscribe();
        res.end();
      }
    });
    req.on("close", unsubscribe);
  });

  app.post("/api/files/scan/:id/cancel", (req, res) => {
    const scan = remote.scans.cancel(String(req.params.id));
    if (!scan) {
      res.status(404).json({ error: "Scan not found" });
      return;
    }
    res.json({ scan });
  });

  app.post("/api/hosts/:id/network-check", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const result = await ctx.ssh.withSsh(
        host,
        (conn) =>
          runNetworkCheck(conn, {
            zerotierIp: host.zerotierIp,
            socks5Enabled: ctx.dashboard.getSocks5().enabled,
          }),
        { dedupeKey: "network" },
      );
      res.json({ result });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/gateway", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const gateway = await ctx.ssh.withSsh(host, async (conn) => {
        const result = await execCommand(conn, powershellCommand(GATEWAY_SCRIPT), { timeoutMs: 20_000 });
        return result.stdout.trim() || null;
      }, { dedupeKey: "gateway" });
      res.json({ gateway });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/tunnels", (_req, res) => {
    res.json({ tunnels: remote.tunnels.list() });
  });

  app.post("/api/hosts/:id/tunnels", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const tunnel = await remote.tunnels.open(host, String(req.body?.targetIp ?? ""), Number(req.body?.targetPort));
      res.status(201).json({ tunnel });
    } catch (err) {
      next(err);
    }
  });

  app.delete("/api/tunnels/:id", async (req, res, next) => {
    try {
      await remote.tunnels.close(String(req.params.id));
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });
}

async function runScan(
  ctx: AppContext,
  remote: RemoteServices,
  hostId: string,
  scanId: string,
  script: string,
  basePath: string,
): Promise<void> {
  const host = await ctx.hosts.get(hostId);
  if (!host) {
    remote.scans.finish(scanId, "failed", "Host not found");
    return;
  }
  let resolved: Awaited<ReturnType<typeof ctx.ssh.connect>> | undefined;
  try {
    resolved = await ctx.ssh.connect(host);
    const conn = resolved.conn;
    remote.scans.attach(scanId, conn);
    await execStream(
      conn,
      scanCommand(script),
      (line, which) => {
        if (which !== "stdout") return;
        const progress = parseScanProgress(line);
        if (progress) remote.scans.applyProgress(scanId, progress);
        const item = parseScanLine(line, basePath);
        if (item) remote.scans.addItem(scanId, item);
      },
      { timeoutMs: 10 * 60_000, onChannel: (stream) => remote.scans.attach(scanId, conn, stream) },
    );
    const current = remote.scans.get(scanId);
    if (current?.status === "running") remote.scans.finish(scanId, "done");
  } catch (err) {
    const current = remote.scans.get(scanId);
    if (current?.status === "cancelled") return;
    remote.scans.finish(scanId, "failed", err instanceof Error ? err.message : String(err));
  } finally {
    resolved?.conn.end();
  }
}

async function requireHost(ctx: AppContext, id: string) {
  const host = await ctx.hosts.get(id);
  if (!host) {
    throw Object.assign(new Error("Host not found"), { status: 404 });
  }
  return host;
}

function publicVncProgress(progress: {
  id: string;
  hostId: string;
  status: string;
  stage: string;
  label: string;
  percent: number;
  startedAt: string;
  error: string | null;
  sessionId: string | null;
  password: string | null;
  monitors: unknown[];
}) {
  return {
    id: progress.id,
    hostId: progress.hostId,
    status: progress.status,
    stage: progress.stage,
    label: progress.label,
    percent: progress.percent,
    startedAt: progress.startedAt,
    error: progress.error,
    sessionId: progress.sessionId,
    password: progress.status === "succeeded" ? progress.password : null,
    monitors: progress.monitors,
  };
}

