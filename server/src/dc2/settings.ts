import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const run = promisify(execFile);

export interface ConnectivitySettings {
  labIpv6Host: string;
  labIpv6Port: number;
  labZeroTierIp: string;
  labTailscaleHost: string;
  labProbePort: number;
  labHostKey: string;
  sshUser: string;
  reversePortStart: number;
  tailscaleAuthKey: string;
  tailscaleApiToken: string;
  zerotierApiToken: string;
  enrollmentTokenHash: string;
  enrollmentToken: string;
  enrollmentExpiresAt: string;
  enrollmentTokenDays: number;
  enrollmentRevoked: boolean;
  enrollmentRequireApproval: boolean;
  enrollListenerEnabled: boolean;
  enrollListenerPort: number;
  enrollLanAddress: string;
  enrollZeroTierAddress: string;
  ddnsHost: string;
  ddnsPort: number;
  ddnsEnabled: boolean;
}

const settingsSchema = z.object({
  labIpv6Host: z.string().trim().min(1).max(253).default("2600:4040:7cd9:7100::110"),
  labIpv6Port: z.coerce.number().int().min(1).max(65535).default(47822),
  labZeroTierIp: z.string().trim().max(64).default(""),
  labTailscaleHost: z.string().trim().min(1).max(253).default("lab.mouse-rudd.ts.net"),
  labProbePort: z.coerce.number().int().min(1).max(65535).default(3844),
  labHostKey: z.string().trim().max(2000).default(""),
  sshUser: z.string().trim().min(1).max(64).default("dhd-dc2"),
  reversePortStart: z.coerce.number().int().min(1024).max(65535).default(23000),
  tailscaleAuthKey: z.string().max(500).default(""),
  tailscaleApiToken: z.string().max(500).default(""),
  zerotierApiToken: z.string().max(500).default(""),
  enrollmentTokenHash: z.string().max(128).default(""),
  enrollmentToken: z.string().max(200).default(""),
  enrollmentExpiresAt: z.string().max(40).default(""),
  enrollmentTokenDays: z.coerce.number().int().min(1).max(365).default(7),
  enrollmentRevoked: z.boolean().default(false),
  enrollmentRequireApproval: z.boolean().default(false),
  enrollListenerEnabled: z.boolean().default(false),
  enrollListenerPort: z.coerce.number().int().min(1).max(65535).default(3845),
  enrollLanAddress: z.string().trim().max(64).default("192.168.5.110"),
  enrollZeroTierAddress: z.string().trim().max(64).default(""),
  ddnsHost: z.string().trim().min(1).max(253).default("ho44746.glddns.com"),
  ddnsPort: z.coerce.number().int().min(1).max(65535).default(47822),
  ddnsEnabled: z.boolean().default(false),
});

export const DEFAULT_CONNECTIVITY: ConnectivitySettings = {
  labIpv6Host: "2600:4040:7cd9:7100::110",
  labIpv6Port: 47822,
  labZeroTierIp: "",
  labTailscaleHost: "lab.mouse-rudd.ts.net",
  labProbePort: 3844,
  labHostKey: "",
  sshUser: "dhd-dc2",
  reversePortStart: 23000,
  tailscaleAuthKey: "",
  tailscaleApiToken: "",
  zerotierApiToken: "",
  enrollmentTokenHash: "",
  enrollmentToken: "",
  enrollmentExpiresAt: "",
  enrollmentTokenDays: 7,
  enrollmentRevoked: false,
  enrollmentRequireApproval: false,
  enrollListenerEnabled: false,
  enrollListenerPort: 3845,
  enrollLanAddress: "192.168.5.110",
  enrollZeroTierAddress: "",
  ddnsHost: "ho44746.glddns.com",
  ddnsPort: 47822,
  ddnsEnabled: false,
};

export function redactConnectivity(settings: ConnectivitySettings) {
  return {
    labIpv6Host: settings.labIpv6Host,
    labIpv6Port: settings.labIpv6Port,
    labZeroTierIp: settings.labZeroTierIp,
    labTailscaleHost: settings.labTailscaleHost,
    labProbePort: settings.labProbePort,
    labHostKeyConfigured: Boolean(settings.labHostKey),
    sshUser: settings.sshUser,
    reversePortStart: settings.reversePortStart,
    tailscaleAuthKeyConfigured: Boolean(settings.tailscaleAuthKey),
    tailscaleApiTokenConfigured: Boolean(settings.tailscaleApiToken),
    zerotierApiTokenConfigured: Boolean(settings.zerotierApiToken),
    enrollmentTokenConfigured: Boolean(settings.enrollmentTokenHash) && !settings.enrollmentRevoked,
    enrollmentExpiresAt: settings.enrollmentExpiresAt,
    enrollmentTokenDays: settings.enrollmentTokenDays,
    enrollmentRequireApproval: settings.enrollmentRequireApproval,
    enrollmentRevoked: settings.enrollmentRevoked,
  };
}

const DASHBOARD_DC2_KEYS = [
  "dc2LabIpv6Host",
  "dc2LabIpv6Port",
  "dc2LabZeroTierIp",
  "dc2LabTailscaleHost",
  "dc2LabProbePort",
  "dc2LabHostKey",
  "dc2SshUser",
  "dc2ReversePortStart",
  "dc2DdnsHost",
  "dc2DdnsPort",
] as const;

export class ConnectivityStore {
  private settings: ConnectivitySettings = { ...DEFAULT_CONNECTIVITY };
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly settingsPath: string) {}

  private loadedFromFile = false;

  /** Load connectivity.json if present. Missing file keeps defaults in memory and does not write. */
  async load(): Promise<ConnectivitySettings> {
    try {
      const raw = await fs.readFile(this.settingsPath, "utf8");
      this.settings = settingsSchema.parse(JSON.parse(raw) as unknown);
      this.loadedFromFile = true;
    } catch {
      this.settings = { ...DEFAULT_CONNECTIVITY };
      this.loadedFromFile = false;
    }
    return this.settings;
  }

  hasFile(): boolean {
    return this.loadedFromFile;
  }

  get(): ConnectivitySettings {
    return this.settings;
  }

  /** Apply seed values in memory when connectivity.json is absent. Does not write any file. */
  seedFromEnv(input: Partial<ConnectivitySettings>): ConnectivitySettings {
    if (this.loadedFromFile) {
      if (!this.settings.labHostKey && input.labHostKey) {
        this.settings = { ...this.settings, labHostKey: input.labHostKey };
      }
      return this.settings;
    }
    this.settings = settingsSchema.parse({
      ...DEFAULT_CONNECTIVITY,
      ...input,
    });
    return this.settings;
  }

  /** Keep a detected host key in memory only. */
  rememberHostKey(labHostKey: string): void {
    if (!this.settings.labHostKey && labHostKey.trim()) {
      this.settings = { ...this.settings, labHostKey: labHostKey.trim() };
    }
  }

  set(input: Partial<ConnectivitySettings>): Promise<ConnectivitySettings> {
    const update = this.writeChain.then(async () => {
      const next = settingsSchema.parse({ ...this.settings, ...input });
      await this.save(next);
      this.settings = next;
      return next;
    });
    this.writeChain = update.then(() => undefined, () => undefined);
    return update;
  }

  private async save(settings: ConnectivitySettings): Promise<void> {
    await fs.mkdir(path.dirname(this.settingsPath), { recursive: true });
    const tmp = this.settingsPath + "." + randomUUID() + ".tmp";
    try {
      await fs.writeFile(tmp, "", { flag: "wx", mode: 0o600 });
      if (process.platform === "win32") {
        const { stdout } = await run("whoami.exe", ["/user", "/fo", "csv", "/nh"]);
        const sid = stdout.match(/"(S-1-(?:\d+-)*\d+)"/)?.[1];
        if (!sid) throw new Error("Could not identify the Windows account running DarkHelpDesk");
        const allowed = new Set(["S-1-5-18", "S-1-5-32-544", sid]);
        await run("icacls.exe", [tmp, "/inheritance:r", "/grant:r", ...Array.from(allowed, (id) => "*" + id + ":F")]);
      }
      await fs.writeFile(tmp, JSON.stringify(settings, null, 2) + "\n", "utf8");
      await fs.rename(tmp, this.settingsPath);
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }
}

/** Read leftover dc2* keys from dashboard.json without rewriting that file. */
export async function readLegacyDashboardConnectivity(dashboardPath: string): Promise<Partial<ConnectivitySettings>> {
  try {
    const raw = JSON.parse(await fs.readFile(dashboardPath, "utf8")) as Record<string, unknown>;
    const patch: Partial<ConnectivitySettings> = {};
    if (typeof raw.dc2LabIpv6Host === "string" && raw.dc2LabIpv6Host.trim()) patch.labIpv6Host = raw.dc2LabIpv6Host.trim();
    if (typeof raw.dc2LabIpv6Port === "number") patch.labIpv6Port = raw.dc2LabIpv6Port;
    if (typeof raw.dc2LabZeroTierIp === "string") patch.labZeroTierIp = raw.dc2LabZeroTierIp.trim();
    if (typeof raw.dc2LabTailscaleHost === "string" && raw.dc2LabTailscaleHost.trim()) {
      patch.labTailscaleHost = raw.dc2LabTailscaleHost.trim();
    }
    if (typeof raw.dc2LabProbePort === "number") patch.labProbePort = raw.dc2LabProbePort;
    if (typeof raw.dc2LabHostKey === "string") patch.labHostKey = raw.dc2LabHostKey.trim();
    if (typeof raw.dc2SshUser === "string" && raw.dc2SshUser.trim()) patch.sshUser = raw.dc2SshUser.trim();
    if (typeof raw.dc2ReversePortStart === "number") patch.reversePortStart = raw.dc2ReversePortStart;
    return patch;
  } catch {
    return {};
  }
}

export function dashboardHasConnectivityKeys(raw: Record<string, unknown>): boolean {
  return DASHBOARD_DC2_KEYS.some((key) => key in raw);
}
