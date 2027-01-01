import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { DashboardPrefs, RelayModePref, Socks5Prefs, SshRouteMode } from "../types.js";
import { resolveRelayMode } from "../types.js";

const prefsSchema = z.object({
  sshRoute: z.enum(["auto", "grokbot", "lab"]).default("auto"),
  socks5Enabled: z.boolean().default(false),
  socks5Host: z.string().trim().min(1).max(253).default("127.0.0.1"),
  socks5Port: z.coerce.number().int().min(1).max(65535).default(1080),
  zerotierNetworkId: z.string().trim().max(32).default(""),
  zerotierApiToken: z.string().max(200).default(""),
  relayMode: z.preprocess((value) => (value === "on" ? "on" : "off"), z.enum(["on", "off"])).default("off"),
  silentMode: z.boolean().default(true),
  snapshotRetentionDays: z.coerce.number().int().min(1).max(365).default(7),
});

export const DEFAULT_PREFS: DashboardPrefs = {
  sshRoute: "auto",
  socks5Enabled: false,
  socks5Host: "127.0.0.1",
  socks5Port: 1080,
  zerotierNetworkId: "",
  zerotierApiToken: "",
  relayMode: "off",
  silentMode: true,
  snapshotRetentionDays: 7,
};

export class DashboardStore {
  private prefs: DashboardPrefs = { ...DEFAULT_PREFS };
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly dashboardPath: string) {}

  async load(): Promise<DashboardPrefs> {
    try {
      const raw = await fs.readFile(this.dashboardPath, "utf8");
      // Fill schema defaults in memory only. Never rewrite an existing dashboard.json on load.
      this.prefs = prefsSchema.parse(JSON.parse(raw) as unknown);
    } catch (err) {
      this.prefs = { ...DEFAULT_PREFS };
      const missing = err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT";
      if (missing) await this.save(this.prefs);
    }
    return this.prefs;
  }

  get(): DashboardPrefs {
    return this.prefs;
  }

  getRoute(): SshRouteMode {
    return this.prefs.sshRoute;
  }

  getRelayMode(): RelayModePref {
    return this.prefs.relayMode;
  }

  isRelayMode(): boolean {
    return resolveRelayMode(this.prefs);
  }

  isSilentMode(): boolean {
    return this.prefs.silentMode !== false;
  }

  getSocks5(): Socks5Prefs {
    return {
      enabled: this.prefs.socks5Enabled,
      host: this.prefs.socks5Host,
      port: this.prefs.socks5Port,
    };
  }

  getZeroTier(): { networkId: string; apiToken: string } {
    return {
      networkId: this.prefs.zerotierNetworkId,
      apiToken: this.prefs.zerotierApiToken,
    };
  }

  async setRoute(sshRoute: SshRouteMode): Promise<DashboardPrefs> {
    return this.patch({ sshRoute });
  }

  async setRelayMode(relayMode: RelayModePref | "auto"): Promise<DashboardPrefs> {
    return this.patch({ relayMode: relayMode === "on" ? "on" : "off" });
  }

  async setSilentMode(silentMode: boolean): Promise<DashboardPrefs> {
    return this.patch({ silentMode });
  }

  async setSocks5(input: Partial<Socks5Prefs>): Promise<DashboardPrefs> {
    return this.patch({
      socks5Enabled: input.enabled ?? this.prefs.socks5Enabled,
      socks5Host: input.host ?? this.prefs.socks5Host,
      socks5Port: input.port ?? this.prefs.socks5Port,
    });
  }

  async setZeroTier(input: { networkId?: string; apiToken?: string }): Promise<DashboardPrefs> {
    const next: Partial<DashboardPrefs> = {};
    if (input.networkId !== undefined) next.zerotierNetworkId = input.networkId.trim();
    if (input.apiToken !== undefined && input.apiToken !== "") next.zerotierApiToken = input.apiToken;
    return this.patch(next);
  }

  async setSnapshotRetentionDays(days: number): Promise<DashboardPrefs> {
    return this.patch({ snapshotRetentionDays: days });
  }

  async clearZeroTierToken(): Promise<DashboardPrefs> {
    return this.patch({ zerotierApiToken: "" });
  }

  async patch(partial: Partial<DashboardPrefs>): Promise<DashboardPrefs> {
    const next = prefsSchema.parse({ ...this.prefs, ...partial });
    this.prefs = next;
    await this.save(next);
    return next;
  }

  private async save(prefs: DashboardPrefs): Promise<void> {
    this.writeChain = this.writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.dashboardPath), { recursive: true });
      const tmp = `${this.dashboardPath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, `${JSON.stringify(prefs, null, 2)}\n`, "utf8");
      await fs.rename(tmp, this.dashboardPath);
    });
    await this.writeChain;
  }
}
