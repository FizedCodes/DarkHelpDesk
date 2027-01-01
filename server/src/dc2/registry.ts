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
  reverseWebrtcPort: z.number().int().min(1).max(65535),
  reverseVncPort: z.number().int().min(1).max(65535),
  provisionToken: z.string().min(8),
  createdAt: z.string().min(1),
  lastBundleAt: z.string().nullable().default(null),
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
      const used = new Set(hosts.flatMap((host) => [host.reverseSshPort, host.reverseWebrtcPort, host.reverseVncPort]));
      const reverseSshPort = nextFreePort(this.reversePortStart, used);
      used.add(reverseSshPort);
      const reverseWebrtcPort = nextFreePort(reverseSshPort + 1, used);
      used.add(reverseWebrtcPort);
      const reverseVncPort = nextFreePort(reverseWebrtcPort + 1, used);
      const keys = await generateDc2KeyPair(`dc2-${hostname || hostId}`);
      const record: Dc2HostRecord = {
        hostId,
        publicKeyOpenSsh: keys.publicKeyOpenSsh,
        privateKeyPem: keys.privateKeyPem,
        reverseSshPort,
        reverseWebrtcPort,
        reverseVncPort,
        provisionToken: crypto.randomBytes(18).toString("hex"),
        createdAt: new Date().toISOString(),
        lastBundleAt: null,
      };
      hosts.push(record);
      return record;
    });
  }

  async markBundled(hostId: string): Promise<void> {
    await this.mutate((hosts) => {
      const record = hosts.find((host) => host.hostId === hostId);
      if (record) record.lastBundleAt = new Date().toISOString();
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
        reverseWebrtcPort: host.reverseWebrtcPort,
        reverseVncPort: host.reverseVncPort,
        comment: `dc2-${host.hostId}`,
      }),
    );
    return `${lines.join("\n")}${lines.length ? "\n" : ""}`;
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

export function nextFreePort(start: number, used: Set<number>): number {
  for (let port = start; port <= 65535; port += 1) {
    if (!used.has(port)) return port;
  }
  throw new Error("No free DC2 reverse ports remain");
}
