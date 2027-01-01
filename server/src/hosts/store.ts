import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { FriendHost } from "../types.js";
import { parseHostInput, parseHostsFile, type HostInput } from "./schema.js";

export class HostStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly configPath: string) {}

  async ensureFile(): Promise<void> {
    try {
      await fs.access(this.configPath);
    } catch {
      await fs.mkdir(path.dirname(this.configPath), { recursive: true });
      await this.writeAll([]);
    }
  }

  async list(): Promise<FriendHost[]> {
    await this.ensureFile();
    const raw = await fs.readFile(this.configPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parseHostsFile(parsed);
  }

  async get(id: string): Promise<FriendHost | undefined> {
    const hosts = await this.list();
    return hosts.find((host) => host.id === id);
  }

  async findByMachineId(machineId: string): Promise<FriendHost | undefined> {
    const id = machineId.trim();
    if (!id) return undefined;
    const hosts = await this.list();
    return hosts.find((host) => host.machineId === id);
  }

  async create(input: unknown): Promise<FriendHost> {
    const data = parseHostInput(input);
    return this.mutate((hosts) => {
      this.assertUnique(hosts, data);
      const host: FriendHost = { id: crypto.randomUUID(), ...data };
      hosts.push(host);
      return host;
    });
  }

  async update(id: string, input: unknown): Promise<FriendHost> {
    const data = parseHostInput(input);
    return this.mutate((hosts) => {
      const index = hosts.findIndex((host) => host.id === id);
      if (index < 0) {
        throw Object.assign(new Error("Host not found"), { status: 404 });
      }
      this.assertUnique(hosts, data, id);
      const host: FriendHost = { id, ...data, machineId: data.machineId ?? hosts[index]?.machineId };
      hosts[index] = host;
      return host;
    });
  }

  async touchLastConnected(id: string, iso: string): Promise<FriendHost | undefined> {
    return this.mutate((hosts) => {
      const host = hosts.find((item) => item.id === id);
      if (!host) return undefined;
      host.lastConnectedAt = iso;
      return host;
    });
  }

  async remove(id: string): Promise<void> {
    await this.mutate((hosts) => {
      const index = hosts.findIndex((host) => host.id === id);
      if (index < 0) {
        throw Object.assign(new Error("Host not found"), { status: 404 });
      }
      hosts.splice(index, 1);
    });
  }

  private assertUnique(hosts: FriendHost[], data: HostInput, ignoreId?: string): void {
    const clash = hosts.find(
      (host) =>
        host.id !== ignoreId &&
        (host.zerotierIp === data.zerotierIp || host.name.toLowerCase() === data.name.toLowerCase()),
    );
    if (clash) {
      throw Object.assign(new Error("A host with that name or ZeroTier IP already exists"), { status: 409 });
    }
  }

  private async mutate<T>(fn: (hosts: FriendHost[]) => T): Promise<T> {
    let result!: T;
    this.writeChain = this.writeChain.then(async () => {
      const hosts = await this.list();
      result = fn(hosts);
      await this.writeAll(hosts);
    });
    await this.writeChain;
    return result;
  }

  private async writeAll(hosts: FriendHost[]): Promise<void> {
    await fs.mkdir(path.dirname(this.configPath), { recursive: true });
    const tmp = `${this.configPath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify({ hosts }, null, 2)}\n`, "utf8");
    await fs.rename(tmp, this.configPath);
  }
}
