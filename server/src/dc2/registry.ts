import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { authorizedKeyLine, generateDc2KeyPair } from "./keys.js";

const hostRecordSchema = z.object({
  hostId: z.string().min(1),
  publicKeyOpenSsh: z.string().min(1),
  privateKeyPem: z.string().min(1),
  reverseSshPort: z.number().int().min(1).max(65535),
  ipv4ReverseSshPort: z.number().int().min(1).max(65535).optional(),
  lanIp: z.string().max(64).optional().default(""),
  tailscaleIp: z.string().max(64).optional().default(""),
  zerotierIp: z.string().max(64).optional().default(""),
  reverseWebrtcPort: z.number().int().min(1).max(65535).optional(),
  reverseVncPort: z.number().int().min(1).max(65535).optional(),
  provisionToken: z.string().min(8),
  createdAt: z.string().min(1),
  lastBundleAt: z.string().nullable().default(null),
  zerotierPending: z.boolean().default(false),
  machineId: z.string().max(80).optional(),
  enrollmentPending: z.boolean().default(false),
  localKey: z.boolean().default(false),
  lastAgentStatus: z
    .object({
      meshUp: z.boolean().optional(),
      ipv6Tunnel: z.string().optional(),
      sessionPath: z.string().optional(),
      lastSeen: z.string().optional(),
    })
    .nullable()
    .default(null),
});

const registrySchema = z.object({
  hosts: z.array(hostRecordSchema).default([]),
});

export type Dc2HostRecord = z.infer<typeof hostRecordSchema>;

export class Dc2Registry {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly registryPath: string,
    private readonly reversePortStart: number,
  ) {}

  async list(): Promise<Dc2HostRecord[]> {
    return (await this.read()).hosts;
  }

  async get(hostId: string): Promise<Dc2HostRecord | undefined> {
    return (await this.read()).hosts.find((host) => host.hostId === hostId);
  }

  async ensureHost(hostId: string, hostname: string): Promise<Dc2HostRecord> {
    return this.mutate(async (hosts) => {
      const existing = hosts.find((host) => host.hostId === hostId);
      if (existing) return existing;
      const used = usedPorts(hosts);
      const reverseSshPort = nextFreePort(this.reversePortStart, used);
      used.add(reverseSshPort);
      const ipv4ReverseSshPort = nextFreePort(this.reversePortStart, used);
      const keys = await generateDc2KeyPair(`dhd-${hostname || hostId}`);
      const record: Dc2HostRecord = {
        hostId,
        publicKeyOpenSsh: keys.publicKeyOpenSsh,
        privateKeyPem: keys.privateKeyPem,
        reverseSshPort,
        ipv4ReverseSshPort,
        lanIp: "",
        tailscaleIp: "",
        zerotierIp: "",
        provisionToken: crypto.randomBytes(18).toString("hex"),
        createdAt: new Date().toISOString(),
        lastBundleAt: null,
        lastAgentStatus: null,
        zerotierPending: false,
        enrollmentPending: false,
        localKey: false,
      };
      hosts.push(record);
      return record;
    });
  }

  async findByMachineId(machineId: string): Promise<Dc2HostRecord | undefined> {
    const id = machineId.trim();
    if (!id) return undefined;
    return (await this.read()).hosts.find((host) => host.machineId === id);
  }

  /** Register a public key generated on the PC. The private key never leaves that PC. */
  async enrollPublicKey(opts: {
    hostId: string;
    hostname: string;
    publicKeyOpenSsh: string;
    machineId: string;
    enrollmentPending?: boolean;
    lanIp?: string;
    tailscaleIp?: string;
    zerotierIp?: string;
  }): Promise<Dc2HostRecord> {
    return this.mutate(async (hosts) => {
      const byMachine = opts.machineId ? hosts.find((host) => host.machineId === opts.machineId) : undefined;
      const existing = byMachine ?? hosts.find((host) => host.hostId === opts.hostId);
      if (existing) {
        existing.publicKeyOpenSsh = opts.publicKeyOpenSsh;
        existing.machineId = opts.machineId || existing.machineId;
        existing.localKey = true;
        existing.enrollmentPending = Boolean(opts.enrollmentPending);
        existing.lastBundleAt = new Date().toISOString();
        if (opts.lanIp) existing.lanIp = opts.lanIp;
        if (opts.tailscaleIp) existing.tailscaleIp = opts.tailscaleIp;
        if (opts.zerotierIp) existing.zerotierIp = opts.zerotierIp;
        if (!existing.ipv4ReverseSshPort) {
          const used = usedPorts(hosts);
          existing.ipv4ReverseSshPort = nextFreePort(this.reversePortStart, used);
        }
        return existing;
      }
      const used = usedPorts(hosts);
      const reverseSshPort = nextFreePort(this.reversePortStart, used);
      used.add(reverseSshPort);
      const ipv4ReverseSshPort = nextFreePort(this.reversePortStart, used);
      const record: Dc2HostRecord = {
        hostId: opts.hostId,
        publicKeyOpenSsh: opts.publicKeyOpenSsh,
        privateKeyPem: "local-only",
        reverseSshPort,
        ipv4ReverseSshPort,
        lanIp: opts.lanIp ?? "",
        tailscaleIp: opts.tailscaleIp ?? "",
        zerotierIp: opts.zerotierIp ?? "",
        provisionToken: crypto.randomBytes(18).toString("hex"),
        createdAt: new Date().toISOString(),
        lastBundleAt: new Date().toISOString(),
        lastAgentStatus: null,
        zerotierPending: false,
        machineId: opts.machineId,
        enrollmentPending: Boolean(opts.enrollmentPending),
        localKey: true,
      };
      hosts.push(record);
      return record;
    });
  }

  async setEnrollmentPending(hostId: string, pending: boolean): Promise<void> {
    await this.mutate((hosts) => {
      const record = hosts.find((host) => host.hostId === hostId);
      if (record) record.enrollmentPending = pending;
      return record;
    });
  }

  async markBundled(hostId: string, zerotierPending = false): Promise<void> {
    await this.mutate((hosts) => {
      const record = hosts.find((host) => host.hostId === hostId);
      if (record) {
        record.lastBundleAt = new Date().toISOString();
        record.zerotierPending = zerotierPending;
      }
      return record;
    });
  }

  async noteStatus(
    hostId: string,
    status: { meshUp?: boolean; ipv6Tunnel?: string; sessionPath?: string; lastSeen?: string },
  ): Promise<void> {
    await this.mutate((hosts) => {
      const record = hosts.find((host) => host.hostId === hostId);
      if (record) record.lastAgentStatus = status;
      return record;
    });
  }

  async remove(hostId: string): Promise<void> {
    await this.mutate((hosts) => {
      const index = hosts.findIndex((host) => host.hostId === hostId);
      if (index >= 0) hosts.splice(index, 1);
      return undefined;
    });
  }

  async authorizedKeysFile(): Promise<string> {
    const hosts = await this.list();
    const lines = hosts.map((host) =>
      authorizedKeyLine({
        publicKeyOpenSsh: host.publicKeyOpenSsh,
        reverseSshPort: host.reverseSshPort,
        ipv4ReverseSshPort: host.ipv4ReverseSshPort,
        comment: `dhd-${host.hostId}`,
      }),
    );
    return `${lines.join("\n")}${lines.length ? "\n" : ""}`;
  }

  authorizedKeyLineFor(record: Dc2HostRecord): string {
    return authorizedKeyLine({
      publicKeyOpenSsh: record.publicKeyOpenSsh,
      reverseSshPort: record.reverseSshPort,
      ipv4ReverseSshPort: record.ipv4ReverseSshPort,
      comment: `dhd-${record.hostId}`,
    });
  }

  async ensureIpv4Ports(): Promise<Dc2HostRecord[]> {
    return this.mutate((hosts) => {
      for (const host of hosts) {
        if (host.ipv4ReverseSshPort) continue;
        const used = usedPorts(hosts);
        host.ipv4ReverseSshPort = nextFreePort(this.reversePortStart, used);
      }
      return hosts;
    });
  }

  private async read(): Promise<{ hosts: Dc2HostRecord[] }> {
    try {
      const raw = await fs.readFile(this.registryPath, "utf8");
      return registrySchema.parse(JSON.parse(raw) as unknown);
    } catch {
      return { hosts: [] };
    }
  }

  private async mutate<T>(fn: (hosts: Dc2HostRecord[]) => T | Promise<T>): Promise<T> {
    let result!: T;
    this.writeChain = this.writeChain.then(async () => {
      const current = await this.read();
      result = await fn(current.hosts);
      await fs.mkdir(path.dirname(this.registryPath), { recursive: true });
      const tmp = `${this.registryPath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, `${JSON.stringify({ hosts: current.hosts }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await fs.rename(tmp, this.registryPath);
    });
    await this.writeChain;
    return result;
  }
}

function usedPorts(hosts: Dc2HostRecord[]): Set<number> {
  const used = new Set<number>();
  for (const host of hosts) {
    used.add(host.reverseSshPort);
    if (host.ipv4ReverseSshPort) used.add(host.ipv4ReverseSshPort);
  }
  return used;
}

export function nextFreePort(start: number, used: Set<number>): number {
  for (let port = start; port <= 65535; port += 1) {
    if (!used.has(port)) return port;
  }
  throw new Error("No free connectivity reverse ports remain");
}
