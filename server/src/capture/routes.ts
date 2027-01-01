import express, { type Request, type Response } from "express";
import type { AppContext } from "../app.js";
import { CAPTURE_CONTROL_ROLES, type DashboardRole } from "../types.js";
import { deriveCaptureStatus } from "./logic.js";
import { deviceTokenMatches } from "./logic.js";

function roleOf(ctx: AppContext, req: Request): DashboardRole {
  return ctx.auth.roleOf(ctx.auth.readToken(req));
}

function requireControl(ctx: AppContext, req: Request, res: Response): boolean {
  if (CAPTURE_CONTROL_ROLES.includes(roleOf(ctx, req))) return true;
  res.status(403).json({ error: "Your role may view snapshots but not start or stop capture" });
  return false;
}

function requireAdmin(ctx: AppContext, req: Request, res: Response): boolean {
  if (roleOf(ctx, req) === "admin") return true;
  res.status(403).json({ error: "Admin role required" });
  return false;
}

async function requireHost(ctx: AppContext, id: string) {
  const host = await ctx.hosts.get(id);
  if (!host) throw Object.assign(new Error("Host not found"), { status: 404 });
  return host;
}

function bearer(req: Request): string {
  const header = req.header("authorization") ?? "";
  return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
}

/** Device authentication: a per-PC agent token (only its hash is stored). */
async function requireAgent(ctx: AppContext, req: Request, res: Response): Promise<string | null> {
  const deviceId = String(req.params.deviceId);
  const host = await ctx.hosts.get(deviceId);
  if (!host) {
    res.status(404).json({ error: "Device not found" });
    return null;
  }
  await ctx.capture.ensure();
  const expected = ctx.capture.deviceState(deviceId).tokenHash;
  if (!expected || !deviceTokenMatches(expected, bearer(req))) {
    res.status(401).json({ error: "Invalid device agent token" });
    return null;
  }
  return deviceId;
}

export function captureView(ctx: AppContext, deviceId: string) {
  const job = ctx.capture.latestJob(deviceId);
  const dev = ctx.capture.deviceState(deviceId);
  const probeOnline = ctx.probes.getStatus(deviceId).online;
  return {
    job,
    status: deriveCaptureStatus({ job, lastHeartbeatAt: dev.lastHeartbeatAt, probeOnline }),
    lastHeartbeatAt: dev.lastHeartbeatAt,
    lastAckAt: dev.lastAckAt,
    ackedState: dev.ackedState,
    agentEnrolled: ctx.capture.hasDeviceToken(deviceId),
    latest: ctx.capture.latestSnapshot(deviceId),
    retentionDays: ctx.dashboard.get().snapshotRetentionDays,
  };
}

export function registerCaptureRoutes(app: express.Express, ctx: AppContext): void {
  // ---- Dashboard (session-authenticated; role-checked per action) ----
  app.get("/api/hosts/:id/capture", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      await ctx.capture.ensure();
      await ctx.capture.prune(ctx.dashboard.get().snapshotRetentionDays).catch(() => 0);
      res.json({ ...captureView(ctx, host.id), role: roleOf(ctx, req) });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/capture/start", async (req, res, next) => {
    try {
      if (!requireControl(ctx, req, res)) return;
      const host = await requireHost(ctx, String(req.params.id));
      const job = await ctx.capture.start(host.id, req.body?.interval_seconds ?? req.body?.intervalSeconds, roleOf(ctx, req));
      res.status(201).json(captureView(ctx, host.id)); void job;
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/capture/stop", async (req, res, next) => {
    try {
      if (!requireControl(ctx, req, res)) return;
      const host = await requireHost(ctx, String(req.params.id));
      const job = await ctx.capture.stop(host.id, roleOf(ctx, req));
      res.json(captureView(ctx, host.id)); void job;
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/capture/snapshots", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      await ctx.capture.ensure();
      res.json(ctx.capture.listSnapshots(host.id, Number(req.query.page ?? 1), Number(req.query.pageSize ?? 12)));
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/capture/snapshots/:snapshotId/image", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      await ctx.capture.ensure();
      const snap = ctx.capture.getSnapshot(host.id, String(req.params.snapshotId));
      if (!snap) {
        res.status(404).json({ error: "Snapshot not found" });
        return;
      }
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "private, no-cache");
      res.sendFile(ctx.capture.snapshotFile(snap));
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/capture/agent-token", async (req, res, next) => {
    try {
      if (!requireAdmin(ctx, req, res)) return;
      const host = await requireHost(ctx, String(req.params.id));
      const token = await ctx.capture.issueDeviceToken(host.id, roleOf(ctx, req));
      res.status(201).json({ deviceId: host.id, agentToken: token, note: "Shown once. Put it in the agent config on that PC; only its hash is kept here." });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/hosts/:id/capture/audit", async (req, res, next) => {
    try {
      if (!requireAdmin(ctx, req, res)) return;
      const host = await requireHost(ctx, String(req.params.id));
      await ctx.capture.ensure();
      res.json({ audit: ctx.capture.auditEntries(host.id) });
    } catch (err) {
      next(err);
    }
  });

  app.put("/api/settings/capture-retention", async (req, res, next) => {
    try {
      if (!requireAdmin(ctx, req, res)) return;
      const days = Number(req.body?.retentionDays ?? req.body?.snapshotRetentionDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        res.status(400).json({ error: "retentionDays must be an integer between 1 and 365" });
        return;
      }
      const prefs = await ctx.dashboard.setSnapshotRetentionDays(days);
      await ctx.capture.ensure();
      const pruned = await ctx.capture.prune(days);
      res.json({ retentionDays: prefs.snapshotRetentionDays, pruned });
    } catch (err) {
      next(err);
    }
  });

  // ---- PC agent (device-token authenticated, exempt from dashboard PIN) ----
  app.get("/api/agent/devices/:deviceId/capture-state", async (req, res, next) => {
    try {
      const deviceId = await requireAgent(ctx, req, res);
      if (!deviceId) return;
      await ctx.capture.touchHeartbeat(deviceId);
      const job = ctx.capture.latestJob(deviceId);
      res.json({
        device_id: deviceId,
        capture_job_id: job?.id ?? null,
        desired_state: job?.desired_state ?? "stopped",
        interval_seconds: job?.interval_seconds ?? 5,
        updated_at: job?.updated_at ?? null,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/agent/devices/:deviceId/heartbeat", async (req, res, next) => {
    try {
      const deviceId = await requireAgent(ctx, req, res);
      if (!deviceId) return;
      await ctx.capture.touchHeartbeat(deviceId);
      res.json({ ok: true, status: captureView(ctx, deviceId).status });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/agent/devices/:deviceId/capture-state/ack", async (req, res, next) => {
    try {
      const deviceId = await requireAgent(ctx, req, res);
      if (!deviceId) return;
      const applied = req.body?.applied_state === "running" ? "running" : "stopped";
      await ctx.capture.ack(deviceId, String(req.body?.capture_job_id ?? ""), applied);
      res.json({ ok: true, applied_state: applied });
    } catch (err) {
      next(err);
    }
  });

  app.post(
    "/api/agent/devices/:deviceId/snapshots",
    express.raw({ type: ["image/jpeg", "application/octet-stream"], limit: "6mb" }),
    async (req, res, next) => {
      try {
        const deviceId = await requireAgent(ctx, req, res);
        if (!deviceId) return;
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const record = await ctx.capture.addSnapshot(deviceId, {
          captureJobId: String(req.header("x-capture-job-id") ?? req.query.capture_job_id ?? ""),
          capturedAt: String(req.header("x-captured-at") ?? req.query.captured_at ?? ""),
          sequence: Number(req.header("x-sequence") ?? req.query.sequence ?? NaN),
          body,
        });
        await ctx.capture.prune(ctx.dashboard.get().snapshotRetentionDays).catch(() => 0);
        res.status(201).json({ snapshot: record });
      } catch (err) {
        next(err);
      }
    },
  );
}
