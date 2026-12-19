import type { Express } from "express";
import express from "express";
import type { AppContext } from "../app.js";
import { execCommand, powershellEncoded } from "../ssh/client.js";
import { runNetworkCheck } from "./network.js";
import { bloatCheckScript, folderScanScript, parseScanLine, scanCommand, type SizeScanStore } from "./scan.js";
import { listingPayload, sftpDelete, sftpList, sftpMkdir, sftpReadFile, sftpRename, sftpStat, sftpWriteFile, withSftp } from "./sftp.js";
import { GATEWAY_SCRIPT, type TunnelManager } from "./tunnels.js";
import { inspectVncTools, queryRemoteMonitors, type VncSessionManager } from "./vnc.js";
import { joinRemotePath, normalizeRemotePath } from "./winpath.js";

export interface RemoteServices {
  vnc: VncSessionManager;
  tunnels: TunnelManager;
  scans: SizeScanStore;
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
      const session = await remote.vnc.start(host);
      res.status(201).json({
        sessionId: session.id,
        password: session.password,
        monitors: session.monitors,
        startedAt: session.startedAt,
      });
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

  app.get("/api/hosts/:id/vnc/monitors", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const monitors = await ctx.ssh.withSsh(host, (conn) => queryRemoteMonitors(conn));
      res.json({ monitors });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/files", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const remotePath = normalizeRemotePath(typeof req.query.path === "string" ? req.query.path : "C:\\");
      const entries = await ctx.ssh.withSsh(host, (conn) => withSftp(conn, (sftp) => sftpList(sftp, remotePath)));
      res.json(listingPayload(remotePath, entries));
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
            powershellEncoded(`
Write-Output ("Desktop=" + [Environment]::GetFolderPath('Desktop'))
Write-Output ("Downloads=" + (Join-Path $env:USERPROFILE 'Downloads'))
Write-Output ("AppDataLocal=" + $env:LOCALAPPDATA)
Write-Output ("Temp=" + $env:TEMP)
Write-Output 'ProgramData=C:\\ProgramData'
Write-Output 'Root=C:\\'
`),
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
      const data = await ctx.ssh.withSsh(host, (conn) => withSftp(conn, (sftp) => sftpReadFile(sftp, remotePath)));
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${remotePath.split("\\").pop()}"`);
      res.send(data);
    } catch (err) {
      next(err);
    }
  });

  app.put(
    "/api/hosts/:id/files/upload",
    express.raw({ type: () => true, limit: "256mb" }),
    async (req, res, next) => {
      try {
        const host = await requireHost(ctx, String(req.params.id));
        const remotePath = normalizeRemotePath(String(req.query.path ?? ""));
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
        await ctx.ssh.withSsh(host, (conn) => withSftp(conn, (sftp) => sftpWriteFile(sftp, remotePath, body)));
        res.json({ ok: true, path: remotePath, bytes: body.length });
      } catch (err) {
        next(err);
      }
    },
  );

  app.post("/api/hosts/:id/files/rename", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const fromPath = normalizeRemotePath(String(req.body?.from ?? ""));
      const toName = String(req.body?.toName ?? "");
      const parent = fromPath.slice(0, fromPath.lastIndexOf("\\")) || fromPath;
      const toPath = joinRemotePath(parent.endsWith(":") ? `${parent}\\` : parent, toName);
      await ctx.ssh.withSsh(host, (conn) => withSftp(conn, (sftp) => sftpRename(sftp, fromPath, toPath)));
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
      await ctx.ssh.withSsh(host, (conn) => withSftp(conn, (sftp) => sftpMkdir(sftp, remotePath)));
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
      const result = await ctx.ssh.withSsh(host, (conn) => runNetworkCheck(conn));
      res.json({ result });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/gateway", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const gateway = await ctx.ssh.withSsh(host, async (conn) => {
        const result = await execCommand(conn, powershellEncoded(GATEWAY_SCRIPT));
        return result.stdout.trim() || null;
      });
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
    await new Promise<void>((resolve, reject) => {
      conn.exec(scanCommand(script), (err, stream) => {
        if (err) {
          reject(err);
          return;
        }
        remote.scans.attach(scanId, conn, stream);
        let buffer = "";
        stream.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const item = parseScanLine(line, basePath);
            if (item) remote.scans.addItem(scanId, item);
          }
        });
        stream.on("close", () => resolve());
        stream.on("error", reject);
      });
    });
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

