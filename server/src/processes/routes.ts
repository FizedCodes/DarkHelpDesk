import type { Express } from "express";
import { z } from "zod";
import type { AppContext } from "../app.js";
import { cleanClixml, execCommand, powershellCommand } from "../ssh/client.js";
import type { SystemLoad } from "./script.js";
import { pathLabel } from "../ssh/routes.js";
import { isProtectedProcess } from "./guard.js";
import { parseKillOutput, parseProcessOutput, ProcessParseError } from "./parse.js";
import { killProcessScript, LOAD_QUERY_SCRIPT, parseLoadOutput, PROCESS_QUERY_SCRIPT } from "./script.js";
import { queryStreamerControl } from "../remote/webrtc.js";
import { readFeatureFlags } from "../remote/feature-flags.js";
import { shouldBlockStreamerKill, streamerQueryConn } from "../remote/keep-session.js";
import { parseProcessOutput as parseProcesses } from "./parse.js";

const QUERY_TIMEOUT_MS = 20_000;
const KILL_TIMEOUT_MS = 30_000;

const killSchema = z.object({
  pid: z.number().int().min(0).max(0xffffffff),
  name: z.string().trim().min(1).max(260),
  tree: z.boolean().optional().default(false),
});

export function registerProcessRoutes(app: Express, ctx: AppContext): void {
  app.get("/api/hosts/:id/load", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const existing = ctx.inflight.get(`load:${host.id}`);
      const load = existing
        ? await existing
        : await (() => {
            const pending = ctx.ssh
              .withSsh(
                host,
                async (conn) => {
                  const streamed = await loadFromStreamer(ctx, host.id, conn);
                  if (streamed) return streamed;
                  const output = await execCommand(conn, powershellCommand(LOAD_QUERY_SCRIPT), { timeoutMs: 20_000 });
                  return parseLoadOrPartial(`${output.stdout}\n${output.stderr}`);
                },
                { dedupeKey: "load" },
              )
              .finally(() => {
                if (ctx.inflight.get(`load:${host.id}`) === pending) ctx.inflight.delete(`load:${host.id}`);
              });
            ctx.inflight.set(`load:${host.id}`, pending);
            return pending;
          })();
      res.json({ load });
    } catch (err) {
      if (err && typeof err === "object" && "status" in err && (err as { status?: number }).status === 404) {
        next(err);
        return;
      }
      res.json({ load: emptyLoad(), error: err instanceof Error ? err.message : "Load query failed" });
    }
  });

  app.get("/api/hosts/:id/processes", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const key = `processes:${host.id}`;
      const existing = ctx.inflight.get(key) as Promise<{ snapshot: ReturnType<typeof parseProcessOutput>; route: string }> | undefined;
      const result = existing
        ? await existing
        : await (() => {
            const pending = ctx.ssh
              .withSsh(
                host,
                async (conn, route) => {
                  const streamed = await processesFromStreamer(ctx, host.id, conn);
                  if (streamed) return { snapshot: streamed, route };
                  const output = await execCommand(conn, powershellCommand(PROCESS_QUERY_SCRIPT), { timeoutMs: QUERY_TIMEOUT_MS });
                  return { snapshot: parseProcessOutput(output.stdout), route };
                },
                { dedupeKey: "processes" },
              )
              .finally(() => {
                if (ctx.inflight.get(key) === pending) ctx.inflight.delete(key);
              });
            ctx.inflight.set(key, pending);
            return pending;
          })();
      res.json({ ...result.snapshot, route: result.route, routeLabel: pathLabel(ctx.dashboard.getSocks5().enabled) });
    } catch (err) {
      if (err && typeof err === "object" && "status" in err && (err as { status?: number }).status === 404) {
        next(err);
        return;
      }
      if (err instanceof ProcessParseError) {
        res.status(502).json({ error: err.message, processes: [], partial: true });
        return;
      }
      res.status(502).json({
        error: err instanceof Error ? err.message : "Process query failed",
        processes: [],
        cores: 1,
        gpuAvailable: false,
        partial: true,
      });
    }
  });

  app.post("/api/hosts/:id/processes/kill", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const parsed = killSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: "Provide a numeric pid and the process name" });
        return;
      }
      const { pid, name, tree } = parsed.data;
      if (isProtectedProcess(name, pid)) {
        res.status(403).json({ error: `${name} (PID ${pid}) is a protected process and cannot be killed`, protected: true });
        return;
      }
      if (shouldBlockStreamerKill({
        keepSession: readFeatureFlags().keepSession,
        liveSession: Boolean(ctx.remote.webrtc.sessionForHost(host.id)),
        name,
      })) {
        res.status(403).json({ error: `${name} (PID ${pid}) is the live remote desktop streamer and cannot be killed`, protected: true });
        return;
      }
      const outcome = await ctx.ssh.withSsh(
        host,
        async (conn) => {
          const output = await execCommand(conn, powershellCommand(killProcessScript({ pid, tree, expectedName: name })), {
            timeoutMs: KILL_TIMEOUT_MS,
            priority: true,
          });
          return parseKillOutput(`${output.stdout}\n${output.stderr}`);
        },
        { priority: true },
      );
      switch (outcome.status) {
        case "ok":
          res.json({ ok: true, killed: outcome.killed, tree });
          return;
        case "notfound":
          res.status(404).json({ error: `PID ${pid} is no longer running` });
          return;
        case "mismatch":
          res.status(409).json({ error: `PID ${pid} is now ${outcome.actualName}, not ${name}. Refresh and try again.` });
          return;
        case "blocked":
          res.status(403).json({ error: `Blocked: ${outcome.reason} is protected`, protected: true });
          return;
        default:
          res.status(502).json({ error: `Kill failed: ${outcome.reason}` });
      }
    } catch (err) {
      next(err);
    }
  });
}

function emptyLoad(): SystemLoad {
  return {
    cpuPercent: null,
    ramUsedGb: null,
    ramTotalGb: null,
    ramPercent: null,
    gpuPercent: null,
    gpuTempC: null,
    vramUsedMb: null,
    vramTotalMb: null,
    sampledAt: new Date().toISOString(),
    batteryPercent: null,
    batteryCharging: null,
    batteryPluggedIn: null,
    deviceKind: "Unknown",
  };
}

function parseLoadOrPartial(raw: string): SystemLoad {
  try {
    return parseLoadOutput(cleanClixml(raw) || raw);
  } catch {
    try {
      return parseLoadOutput(raw);
    } catch {
      return emptyLoad();
    }
  }
}

async function loadFromStreamer(ctx: AppContext, hostId: string, conn: Parameters<typeof execCommand>[0]): Promise<SystemLoad | null> {
  const live = ctx.remote.webrtc.sessionForHost(hostId);
  if (!live) return null;
  try {
    const queryConn = streamerQueryConn({
      keepSession: readFeatureFlags().keepSession,
      sessionConn: live.conn,
      pooledConn: conn,
    });
    const payload = await queryStreamerControl(queryConn, "stats");
    return {
      cpuPercent: numberField(payload.cpuPercent),
      ramUsedGb: numberField(payload.ramUsedGb),
      ramTotalGb: numberField(payload.ramTotalGb),
      ramPercent: numberField(payload.ramPercent),
      gpuPercent: numberField(payload.gpuPercent),
      gpuTempC: numberField(payload.gpuTempC),
      vramUsedMb: numberField(payload.vramUsedMb),
      vramTotalMb: numberField(payload.vramTotalMb),
      sampledAt: typeof payload.sampledAt === "string" ? payload.sampledAt : new Date().toISOString(),
      batteryPercent: numberField(payload.batteryPercent),
      batteryCharging: typeof payload.batteryCharging === "boolean" ? payload.batteryCharging : null,
      batteryPluggedIn: typeof payload.batteryPluggedIn === "boolean" ? payload.batteryPluggedIn : null,
      deviceKind: payload.deviceKind === "Laptop" || payload.deviceKind === "Desktop" ? payload.deviceKind : "Unknown",
    };
  } catch {
    return null;
  }
}

async function processesFromStreamer(
  ctx: AppContext,
  hostId: string,
  conn: Parameters<typeof execCommand>[0],
): Promise<ReturnType<typeof parseProcesses> | null> {
  const live = ctx.remote.webrtc.sessionForHost(hostId);
  if (!live) return null;
  try {
    const queryConn = streamerQueryConn({
      keepSession: readFeatureFlags().keepSession,
      sessionConn: live.conn,
      pooledConn: conn,
    });
    const payload = await queryStreamerControl(queryConn, "processes");
    const marker = `DHD_PROCESSES=${JSON.stringify(payload)}`;
    return parseProcesses(marker);
  } catch {
    return null;
  }
}

function numberField(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function requireHost(ctx: AppContext, id: string) {
  const host = await ctx.hosts.get(id);
  if (!host) {
    throw Object.assign(new Error("Host not found"), { status: 404 });
  }
  return host;
}
