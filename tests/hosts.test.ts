import fs from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { HostStore } from "../server/src/hosts/store.js";
import { parseHostInput } from "../server/src/hosts/schema.js";
import { makeTempEnv, sampleHost } from "./helpers.js";

describe("host config validation and CRUD", () => {
  it("accepts a valid ZeroTier host and defaults the SSH port", () => {
    const parsed = parseHostInput({
      name: "Alex",
      hostname: "ALEX-PC",
      zerotierIp: "10.241.12.34",
      sshUsername: "alex",
      sshKeyPath: "C:\\Lab\\keys\\alex",
    });
    expect(parsed.sshPort).toBe(22);
    expect(parsed.notes).toBe("");
  });

  it("rejects IPs outside 10.241.0.0/16", () => {
    expect(() =>
      parseHostInput({
        ...sampleHost,
        zerotierIp: "192.168.1.10",
      }),
    ).toThrow();
  });

  it("creates, updates, lists, and removes hosts in hosts.json", async () => {
    const { env } = await makeTempEnv();
    const store = new HostStore(env.configPath);
    const created = await store.create(sampleHost);
    expect(created.id).toBeTruthy();
    expect((await store.list()).map((host) => host.name)).toEqual(["Alex"]);

    const updated = await store.update(created.id, { ...sampleHost, notes: "updated" });
    expect(updated.notes).toBe("updated");

    await store.remove(created.id);
    expect(await store.list()).toEqual([]);

    const raw = JSON.parse(await fs.readFile(env.configPath, "utf8")) as { hosts: unknown[] };
    expect(raw.hosts).toEqual([]);
  });

  it("rejects duplicate names or ZeroTier IPs", async () => {
    const { env } = await makeTempEnv();
    const store = new HostStore(env.configPath);
    await store.create(sampleHost);
    await expect(store.create({ ...sampleHost, hostname: "OTHER-PC", zerotierIp: "10.241.0.11" })).rejects.toThrow(/already exists/);
    await expect(store.create({ ...sampleHost, name: "Blair" })).rejects.toThrow(/already exists/);
  });
});
