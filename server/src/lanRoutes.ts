import type { Express } from "express";
import { projectRoot } from "./env.js";
import type { LanDiscoveryResult } from "./lanDiscovery.js";
import { detectLabLanIp, detectLabZeroTierIp, isIPv4 } from "./lanDiscovery.js";
import type { HostStore } from "./hosts/store.js";
import {
  DEFAULT_LAB_ZEROTIER_IP,
  DEFAULT_ZEROTIER_NETWORK_ID,
  generateHeadlessBat,
  generateSetupBat,
  HEADLESS_SCRIPT_FILENAME,
  readLabPublicKey,
  SETUP_SCRIPT_FILENAME,
} from "./setupScript.js";
import { connectSsh, loadPrivateKey, powershellCommand, type SshGateway } from "./ssh/client.js";
import { execCommand } from "./ssh/client.js";
import {
  addressForMode,
  buildOnboardApplyScript,
  linkSummary,
  onboardProbeScript,
  parseOnboardInventory,
  parseOnboardTarget,
  sanitizeHostname,
  type OnboardMode,
} from "./pendingOnboard.js";
import type { DashboardStore } from "./dashboard/store.js";
import type { EnvConfig, FriendHost } from "./types.js";
import { runUninstallSupport } from "./uninstallSupport.js";

export interface LanRouteContext {
  env: EnvConfig;
  hosts: HostStore;
  dashboard: DashboardStore;
  ssh: SshGateway;
  discoverLan: (hosts: FriendHost[]) => Promise<LanDiscoveryResult>;
  onboardExec?: (target: { host: string; port: number; username: string }, script: string) => Promise<{ stdout: string }>;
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
      const headless = req.query.variant === "headless";
      const filename = headless ? HEADLESS_SCRIPT_FILENAME : SETUP_SCRIPT_FILENAME;
      const script = isIPv4(labLanIp)
        ? headless
          ? generateHeadlessBat({
              labLanIp,
              labZeroTierIp,
              zerotierNetworkId,
              publicKey: key.key,
            })
          : generateSetupBat({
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
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.send(script);
        return;
      }
      res.json({
        filename,
        variant: headless ? "headless" : "interactive",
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
                ctx.ssh.withSsh(host, (conn) => execCommand(conn, powershellCommand(script), { timeoutMs: 45_000, priority: true }), { priority: true }),
      });
      res.status(result.ok ? 200 : 502).json(result);
    } catch (err) {
      next(err);
    }
  });

  async function runOnboard(target: { host: string; port: number; username: string }, sshKeyPath: string, script: string): Promise<string> {
    if (ctx.onboardExec) {
      const result = await ctx.onboardExec(target, script);
      return result.stdout ?? "";
    }
    if (!sshKeyPath) throw Object.assign(new Error("SSH private key path is required"), { status: 400 });
    const key = await loadPrivateKey(sshKeyPath);
    const conn = await connectSsh({ host: target.host, port: target.port, username: target.username }, key, 20_000);
    try {
      const result = await execCommand(conn, powershellCommand(script), { timeoutMs: 90_000 });
      return result.stdout ?? "";
    } finally {
      conn.end();
    }
  }

  app.post("/api/onboard/probe", async (req, res, next) => {
    try {
      const endpoint = parseOnboardTarget(typeof req.body?.target === "string" ? req.body.target : "");
      const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
      if (!username) {
        res.status(400).json({ error: "SSH username is required" });
        return;
      }
      const hosts = await ctx.hosts.list();
      const sshKeyPath =
        typeof req.body?.sshKeyPath === "string" && req.body.sshKeyPath.trim()
          ? req.body.sshKeyPath.trim()
          : (hosts[0]?.sshKeyPath ?? "");
      let stdout = "";
      try {
        stdout = await runOnboard({ ...endpoint, username }, sshKeyPath, onboardProbeScript());
      } catch (err) {
        res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
      const inventory = parseOnboardInventory(stdout, hosts, endpoint.host);
      if (!inventory.username) inventory.username = username;
      res.json({ inventory, endpoint, notes: linkSummary(inventory) });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/onboard/apply", async (req, res, next) => {
    try {
      const mode = req.body?.mode;
      if (mode !== "lan" && mode !== "zerotier" && mode !== "tailscale") {
        res.status(400).json({ error: "mode must be lan, zerotier, or tailscale" });
        return;
      }
      const endpoint = parseOnboardTarget(typeof req.body?.target === "string" ? req.body.target : "");
      const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
      if (!username) {
        res.status(400).json({ error: "SSH username is required" });
        return;
      }
      const hosts = await ctx.hosts.list();
      const sshKeyPath =
        typeof req.body?.sshKeyPath === "string" && req.body.sshKeyPath.trim()
          ? req.body.sshKeyPath.trim()
          : (hosts[0]?.sshKeyPath ?? "");
      const labLanIp = typeof req.body?.labLanIp === "string" && isIPv4(req.body.labLanIp.trim()) ? req.body.labLanIp.trim() : detectLabLanIp();
      if (!labLanIp) {
        res.status(400).json({ error: "Lab LAN IP must be an IPv4 address" });
        return;
      }
      const labZeroTierIp = detectLabZeroTierIp() || DEFAULT_LAB_ZEROTIER_IP;
      const zerotierNetworkId =
        (typeof req.body?.zerotierNetworkId === "string" && req.body.zerotierNetworkId.trim()) ||
        ctx.dashboard.getZeroTier().networkId ||
        ctx.env.zerotierNetworkId ||
        DEFAULT_ZEROTIER_NETWORK_ID;
      const key = await readLabPublicKey(projectRoot(), sshKeyPath ? [`${sshKeyPath}.pub`] : []);
      const script = buildOnboardApplyScript({
        mode: mode as OnboardMode,
        publicKey: key.key,
        labLanIp,
        labZeroTierIp,
        zerotierNetworkId,
      });
      let stdout = "";
      try {
        stdout = await runOnboard({ ...endpoint, username }, sshKeyPath, script);
      } catch (err) {
        res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
      const inventory = parseOnboardInventory(
        typeof req.body?.inventoryStdout === "string" ? req.body.inventoryStdout : "",
        hosts,
        endpoint.host,
      );
      const probed = req.body?.inventory && typeof req.body.inventory === "object" ? req.body.inventory : inventory;
      const address = addressForMode(mode, {
        hostname: String(probed.hostname ?? ""),
        username: String(probed.username ?? username),
        lanIp: typeof probed.lanIp === "string" ? probed.lanIp : null,
        openSshInstalled: Boolean(probed.openSshInstalled),
        openSshRunning: Boolean(probed.openSshRunning),
        zerotierInstalled: Boolean(probed.zerotierInstalled),
        zerotierJoined: Boolean(probed.zerotierJoined),
        zerotierIp: typeof probed.zerotierIp === "string" ? probed.zerotierIp : null,
        tailscaleInstalled: Boolean(probed.tailscaleInstalled),
        tailscaleConnected: Boolean(probed.tailscaleConnected),
        tailscaleIp: typeof probed.tailscaleIp === "string" ? probed.tailscaleIp : null,
        alreadyInFleet: Boolean(probed.alreadyInFleet),
        existingHostId: typeof probed.existingHostId === "string" ? probed.existingHostId : null,
      }, endpoint, stdout);
      const existing = hosts.find((host) => host.zerotierIp === address || host.routes.lab.host === address);
      if (existing) {
        res.json({ host: existing, stdout, address, reused: true });
        return;
      }
      const hostname = sanitizeHostname(String(probed.hostname ?? ""), address.replace(/\./g, "-"));
      const name = (typeof req.body?.name === "string" && req.body.name.trim()) || hostname;
      const sshPort = address === endpoint.host ? endpoint.port : 22;
      const samePc = hosts.find((host) => host.hostname.toLowerCase() === hostname.toLowerCase());
      if (samePc) {
        const updated = await ctx.hosts.update(samePc.id, {
          name: samePc.name,
          hostname: samePc.hostname,
          zerotierIp: address,
          sshUsername: username,
          sshPort,
          sshKeyPath: samePc.sshKeyPath,
          notes: samePc.notes,
          connectionMode: mode,
          lanExpiryDays: mode === "lan" ? 30 : null,
          lastConnectedAt: new Date().toISOString(),
          routes: { lab: { host: address, port: sshPort }, grokbot: samePc.routes.grokbot },
          routeOverride: samePc.routeOverride,
          primaryRoute: samePc.primaryRoute,
          autoFailover: samePc.autoFailover,
          hidden: samePc.hidden,
        });
        res.json({ host: updated, stdout, address, reused: true });
        return;
      }
      const host = await ctx.hosts.create({
        name: name.slice(0, 80),
        hostname,
        zerotierIp: address,
        sshUsername: username,
        sshPort,
        sshKeyPath: sshKeyPath || "C:\\Lab\\keys\\darktech_ed25519",
        notes: `Headless onboard ${mode}`,
        connectionMode: mode,
        lanExpiryDays: mode === "lan" ? 30 : undefined,
        lastConnectedAt: new Date().toISOString(),
        routes: { lab: { host: address, port: sshPort }, grokbot: null },
        routeOverride: "inherit",
        primaryRoute: "lab",
        autoFailover: true,
      });
      res.status(201).json({ host, stdout, address, reused: false });
    } catch (err) {
      next(err);
    }
  });
}
