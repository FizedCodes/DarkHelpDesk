import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { sshBannerProbe } from "../server/src/hosts/probe.js";
import { ArchiveStore } from "../server/src/logs/archive.js";
import { nodeIdFromZeroTierMac, parseNeighborMac } from "../server/src/zerotier/lab-peers.js";
import { makeTempEnv } from "./helpers.js";

function listenBanner(banner: string, delayMs = 0): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      const send = () => socket.write(`${banner}\r\n`);
      if (delayMs > 0) setTimeout(send, delayMs);
      else send();
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to bind test port"));
        return;
      }
      resolve({
        port: address.port,
        close: () =>
          new Promise((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}

describe("latency probe reports TCP RTT", () => {
  it("does not wait for a delayed SSH banner before recording latency", async () => {
    const ssh = await listenBanner("SSH-2.0-OpenSSH_9.6", 180);
    const started = Date.now();
    const result = await sshBannerProbe("127.0.0.1", ssh.port, 800);
    const elapsed = Date.now() - started;
    await ssh.close();
    expect(result.online).toBe(true);
    expect(result.latencyMs).not.toBeNull();
    expect(result.latencyMs ?? 999).toBeLessThan(120);
    expect(elapsed).toBeGreaterThanOrEqual(160);
  });
});

describe("archive cleanup and path safety", () => {
  it("lists storage, deletes selected sessions, and rejects traversal", async () => {
    const { app, env } = await makeTempEnv();
    const session = path.join(env.logRoot, "Alex (ALEX-PC)", "2026-12-01_10-00-00");
    await fs.mkdir(session, { recursive: true });
    await fs.writeFile(path.join(session, "verbose-scan.log"), "old scan\n");
    await fs.writeFile(path.join(env.logRoot, "live-session.log"), "keep me\n");

    const listed = await request(app).get("/api/archives");
    expect(listed.status).toBe(200);
    expect(listed.body.usedBytes).toBeGreaterThan(0);
    expect(listed.body.friends[0]?.sessions[0]?.date).toBe("2026-12-01");

    const traversal = await request(app).post("/api/archives/delete").send({ paths: ["../secret.txt"] });
    expect(traversal.status).toBe(400);

    const reserved = await request(app).post("/api/archives/delete").send({ paths: ["live-session.log"] });
    expect(reserved.status).toBe(400);

    const removed = await request(app)
      .post("/api/archives/delete")
      .send({ paths: ["Alex (ALEX-PC)/2026-12-01_10-00-00"] });
    expect(removed.status).toBe(200);
    expect(removed.body.reclaimedBytes).toBeGreaterThan(0);
    await expect(fs.stat(session)).rejects.toThrow();
    expect(await fs.readFile(path.join(env.logRoot, "live-session.log"), "utf8")).toContain("keep me");
  });

  it("clears old captures while keeping the latest N", async () => {
    const { env } = await makeTempEnv();
    const store = new ArchiveStore(env.logRoot);
    const folder = path.join(env.logRoot, "Alex (ALEX-PC)");
    for (const stamp of ["2026-11-01_10-00-00", "2026-12-20_10-00-00", "2026-12-25_10-00-00"]) {
      await fs.mkdir(path.join(folder, stamp), { recursive: true });
      await fs.writeFile(path.join(folder, stamp, "diagnosis.md"), stamp);
    }
    const kept = await store.deleteOld({ keepLatest: 1 });
    expect(kept.deleted).toHaveLength(2);
    const listed = await store.list();
    expect(listed[0]?.sessions.map((session) => session.id)).toEqual(["2026-12-25_10-00-00"]);
  });
});

describe("removed Server Tools routes", () => {
  it("no longer serves the Server Tools API", async () => {
    const { app } = await makeTempEnv();
    const res = await request(app).get("/api/server-tools");
    expect(res.status).toBe(404);
  });
});

describe("ZeroTier neighbor mapping", () => {
  it("reads a peer MAC and converts it to a node id", () => {
    expect(parseNeighborMac("10.241.0.10 02-fc-ba-eb-9b-6c", "10.241.0.10")).toBe("02-fc-ba-eb-9b-6c");
    expect(nodeIdFromZeroTierMac("02:fc:ba:eb:9b:6c")).toBe("fcbaeb9b6c");
  });
});
