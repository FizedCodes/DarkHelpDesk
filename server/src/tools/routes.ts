import crypto from "node:crypto";
import type { Express } from "express";
import type { AppContext } from "../app.js";
import { execCommand, powershellCommand } from "../ssh/client.js";
import { coopCloseAllScript, coopDisableScript, coopEnableScript, COOP_INSPECT_SCRIPT, parseCoopInspect } from "./coop.js";
import type { LabForwardManager } from "./lab-forward.js";
import {
  FORWARD_PRESETS,
  LAB_ZEROTIER_HINT,
  PEER_BLOCK_RULE,
  ServerToolsValidationError,
  validateCoopInput,
  validateForwardInput,
  ZEROTIER_PEER_CIDR,
  type CoopSession,
  type PortForwardRule,
} from "./schema.js";
import type { ServerToolsStore } from "./store.js";

export interface ServerToolsServices {
  store: ServerToolsStore;
  forwards: LabForwardManager;
}

export function registerServerToolsRoutes(app: Express, ctx: AppContext, tools: ServerToolsServices): void {
  app.get("/api/server-tools", async (_req, res, next) => {
    try {
      const state = tools.store.get();
      res.json({
        presets: FORWARD_PRESETS,
        forwards: state.forwards,
        coop: state.coop,
        zerotierCidr: ZEROTIER_PEER_CIDR,
        labZeroTierHint: LAB_ZEROTIER_HINT,
        container: tools.forwards.containerName(),
        peerBlockRule: PEER_BLOCK_RULE,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/server-tools/forwards", async (req, res, next) => {
    try {
      const input = validateForwardInput(req.body ?? {});
      const previous = tools.store.get();
      const rule: PortForwardRule = { id: crypto.randomUUID(), ...input };
      const nextForwards = [...previous.forwards, rule];
      await applyForwards(tools, previous.forwards, nextForwards);
      res.status(201).json({ forward: rule, forwards: tools.store.get().forwards });
    } catch (err) {
      handleToolsError(err, res, next);
    }
  });

  app.put("/api/server-tools/forwards/:id", async (req, res, next) => {
    try {
      const previous = tools.store.get();
      const current = previous.forwards.find((item) => item.id === String(req.params.id));
      if (!current) {
        res.status(404).json({ error: "Port forward not found" });
        return;
      }
      const input = validateForwardInput({ ...current, ...req.body, enabled: req.body?.enabled ?? current.enabled });
      const nextForwards = previous.forwards.map((item) => (item.id === current.id ? { ...item, ...input } : item));
      await applyForwards(tools, previous.forwards, nextForwards);
      res.json({ forwards: tools.store.get().forwards });
    } catch (err) {
      handleToolsError(err, res, next);
    }
  });

  app.delete("/api/server-tools/forwards/:id", async (req, res, next) => {
    try {
      const previous = tools.store.get();
      const nextForwards = previous.forwards.filter((item) => item.id !== String(req.params.id));
      if (nextForwards.length === previous.forwards.length) {
        res.status(404).json({ error: "Port forward not found" });
        return;
      }
      await applyForwards(tools, previous.forwards, nextForwards);
      res.json({ forwards: tools.store.get().forwards });
    } catch (err) {
      handleToolsError(err, res, next);
    }
  });

  app.get("/api/hosts/:id/coop", async (req, res, next) => {
    try {
      const host = await requireHost(ctx, String(req.params.id));
      const sessions = tools.store.get().coop.filter((item) => item.hostId === host.id);
      let rules: ReturnType<typeof parseCoopInspect> = [];
      try {
        rules = await ctx.ssh.withSsh(host, async (conn) => {
          const output = await execCommand(conn, powershellCommand(COOP_INSPECT_SCRIPT), { timeoutMs: 20_000 });
          return parseCoopInspect(output.stdout);
        });
      } catch {
        rules = [];
      }
      res.json({ sessions, rules, silent: true });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/hosts/:id/coop", async (req, res, next) => {
    try {
      if (req.body?.confirm !== true) {
        res.status(409).json({
          error: "Confirm before changing Windows Firewall on the selected PC",
          warning: `This opens one inbound port for ZeroTier peers (${ZEROTIER_PEER_CIDR}) and coordinates with ${PEER_BLOCK_RULE}.`,
        });
        return;
      }
      const host = await requireHost(ctx, String(req.params.id));
      const input = validateCoopInput({ ...req.body, hostId: host.id });
      const previous = tools.store.get();
      const session: CoopSession = {
        id: crypto.randomUUID(),
        hostId: host.id,
        hostName: host.name,
        hostname: host.hostname,
        port: input.port,
        protocol: input.protocol,
        createdAt: new Date().toISOString(),
      };
      const nextCoop = [...previous.coop, session];
      const hostOpen = nextCoop.filter((item) => item.hostId === host.id);
      await ctx.ssh.withSsh(host, (conn) =>
        execCommand(conn, powershellCommand(coopEnableScript(session, hostOpen)), { timeoutMs: 30_000 }),
      );
      await tools.store.setCoop(nextCoop);
      res.status(201).json({ session, coop: tools.store.get().coop });
    } catch (err) {
      handleToolsError(err, res, next);
    }
  });

  app.delete("/api/hosts/:id/coop/:sessionId", async (req, res, next) => {
    try {
      if (req.body?.confirm !== true && req.query.confirm !== "1") {
        res.status(409).json({ error: "Confirm before removing the temporary firewall rule" });
        return;
      }
      const host = await requireHost(ctx, String(req.params.id));
      const previous = tools.store.get();
      const session = previous.coop.find((item) => item.id === String(req.params.sessionId) && item.hostId === host.id);
      if (!session) {
        res.status(404).json({ error: "Co-op session not found" });
        return;
      }
      const nextCoop = previous.coop.filter((item) => item.id !== session.id);
      const remaining = nextCoop.filter((item) => item.hostId === host.id);
      await ctx.ssh.withSsh(host, (conn) =>
        execCommand(conn, powershellCommand(coopDisableScript(session, remaining)), { timeoutMs: 30_000 }),
      );
      await tools.store.setCoop(nextCoop);
      res.json({ coop: tools.store.get().coop });
    } catch (err) {
      handleToolsError(err, res, next);
    }
  });

  app.post("/api/server-tools/coop/close-all", async (req, res, next) => {
    try {
      if (req.body?.confirm !== true) {
        res.status(409).json({ error: "Confirm before closing every co-op port" });
        return;
      }
      const previous = tools.store.get();
      const hostIds = [...new Set(previous.coop.map((item) => item.hostId))];
      for (const hostId of hostIds) {
        const host = await ctx.hosts.get(hostId);
        if (!host) continue;
        await ctx.ssh.withSsh(host, (conn) => execCommand(conn, powershellCommand(coopCloseAllScript()), { timeoutMs: 30_000 }));
      }
      await tools.store.setCoop([]);
      res.json({ coop: [] });
    } catch (err) {
      handleToolsError(err, res, next);
    }
  });
}

async function applyForwards(tools: ServerToolsServices, previous: PortForwardRule[], next: PortForwardRule[]): Promise<void> {
  await tools.store.setForwards(next);
  try {
    await tools.forwards.apply(next);
  } catch (err) {
    await tools.store.setForwards(previous);
    await tools.forwards.apply(previous).catch(() => undefined);
    throw err;
  }
}

function handleToolsError(err: unknown, res: { status: (code: number) => { json: (body: unknown) => void } }, next: (err: unknown) => void): void {
  if (err instanceof ServerToolsValidationError) {
    res.status(400).json({ error: err.message });
    return;
  }
  next(err);
}

async function requireHost(ctx: AppContext, id: string) {
  const host = await ctx.hosts.get(id);
  if (!host) {
    throw Object.assign(new Error("Host not found"), { status: 404 });
  }
  return host;
}
