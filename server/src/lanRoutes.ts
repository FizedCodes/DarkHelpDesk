import type { Express } from "express";
import { projectRoot } from "./env.js";
import type { LanDiscoveryResult } from "./lanDiscovery.js";
import { detectLabLanIp, detectLabZeroTierIp, isIPv4 } from "./lanDiscovery.js";
import type { HostStore } from "./hosts/store.js";
import {
  DEFAULT_LAB_ZEROTIER_IP,
  DEFAULT_ZEROTIER_NETWORK_ID,
  generateSetupBat,
  readLabPublicKey,
  SETUP_SCRIPT_FILENAME,
} from "./setupScript.js";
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

  app.get("/api/setup-script", async (req, res, next) => {
    try {
      const hosts = await ctx.hosts.list();
      const queryLan = typeof req.query.labLanIp === "string" ? req.query.labLanIp.trim() : "";
      const queryNet = typeof req.query.zerotierNetworkId === "string" ? req.query.zerotierNetworkId.trim() : "";
      const labLanIp = queryLan || detectLabLanIp() || "";
      const labZeroTierIp = detectLabZeroTierIp() || DEFAULT_LAB_ZEROTIER_IP;
      const configured = ctx.dashboard.getZeroTier().networkId || ctx.env.zerotierNetworkId || "";
      const zerotierNetworkId = queryNet || configured || DEFAULT_ZEROTIER_NETWORK_ID;
      const key = await readLabPublicKey(
        projectRoot(),
        hosts.map((host) => `${host.sshKeyPath}.pub`),
      );
      const script = isIPv4(labLanIp)
        ? generateSetupBat({
            labLanIp,
            labZeroTierIp,
            zerotierNetworkId,
            publicKey: key.key,
          })
        : "";
      if (req.query.download === "1") {
        if (!script) {
          res.status(400).json({ error: "Lab LAN IP must be an IPv4 address" });
          return;
        }
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Disposition", `attachment; filename="${SETUP_SCRIPT_FILENAME}"`);
        res.send(script);
        return;
      }
      res.json({
        filename: SETUP_SCRIPT_FILENAME,
        labLanIp,
        labZeroTierIp,
        zerotierNetworkId,
        publicKeySource: key.source,
        placeholder: key.placeholder,
        script,
      });
    } catch (err) {
      next(err);
    }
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
                ctx.ssh.withSsh(host, (conn) => execCommand(conn, powershellCommand(script), { timeoutMs: 45_000 })),
      });
      res.status(result.ok ? 200 : 502).json(result);
    } catch (err) {
      next(err);
    }
  });
}
