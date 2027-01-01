import type { Express } from "express";
import { projectRoot } from "./env.js";
import type { LanDiscoveryResult } from "./lanDiscovery.js";
import type { HostStore } from "./hosts/store.js";
import { readLabPublicKey } from "./setupScript.js";
import { powershellCommand, type SshGateway } from "./ssh/client.js";
import { execCommand } from "./ssh/client.js";
import type { DashboardStore } from "./dashboard/store.js";
import type { EnvConfig, FriendHost } from "./types.js";
import { runUninstallSupport } from "./uninstallSupport.js";

export interface LanRouteContext {
  env: EnvConfig;
  hosts: HostStore;
  dashboard: DashboardStore;
  ssh: SshGateway;
  discoverLan: (hosts: FriendHost[]) => Promise<LanDiscoveryResult>;
}

export function registerLanRoutes(app: Express, ctx: LanRouteContext): void {
  const discover = async (res: { json: (body: unknown) => void }, next: (err: unknown) => void) => {
    try {
      const hosts = await ctx.hosts.list();
      res.json(await ctx.discoverLan(hosts));
    } catch (err) {
      next(err);
    }
  };

  app.post("/api/hosts/discover-lan", async (_req, res, next) => {
    await discover(res, next);
  });

  app.get("/api/lan/discover", async (_req, res, next) => {
    await discover(res, next);
  });

  app.post("/api/hosts/:id/uninstall-support", async (req, res, next) => {
    try {
      const requested = req.body?.mode;
      const mode = requested == null || requested === "remote-and-remove" ? "remote-and-remove" : requested === "remove-only" ? "remove-only" : null;
      if (!mode) {
        res.status(400).json({ error: "mode must be remote-and-remove or remove-only" });
        return;
      }
      const host = await ctx.hosts.get(String(req.params.id));
      if (!host) {
        res.status(404).json({ error: "Host not found" });
        return;
      }
      const key = await readLabPublicKey(projectRoot(), [`${host.sshKeyPath}.pub`]);
      const result = await runUninstallSupport({
        mode,
        host,
        publicKey: key.key,
        removeHost: (id) => ctx.hosts.remove(id),
        runRemote:
          mode === "remove-only"
            ? undefined
            : async (script) =>
                ctx.ssh.withSsh(host, (conn) => execCommand(conn, powershellCommand(script), { timeoutMs: 45_000, priority: true }), { priority: true }),
      });
      res.status(result.ok ? 200 : 502).json(result);
    } catch (err) {
      next(err);
    }
  });
}
