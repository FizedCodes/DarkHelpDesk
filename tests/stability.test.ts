import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Server, utils } from "ssh2";
import { AuthService } from "../server/src/auth.js";
import { DashboardStore } from "../server/src/dashboard/store.js";
import { JobStore, MAX_FINISHED_JOBS, MAX_JOB_LINES } from "../server/src/jobs.js";
import { LiveLog } from "../server/src/logs/live.js";
import { SshGateway } from "../server/src/ssh/client.js";
import type { FriendHost } from "../server/src/types.js";

const hostBase: Omit<FriendHost, "sshKeyPath" | "routes" | "sshPort"> = {
  id: "host-1",
  name: "Alex",
  hostname: "ALEX-PC",
  zerotierIp: "127.0.0.1",
  sshUsername: "alex",
  notes: "",
  routeOverride: "inherit",
  primaryRoute: "lab",
  autoFailover: true,
};

describe("stability guards", () => {
  it("caps job log lines and evicts old finished jobs", () => {
    const jobs = new JobStore();
    const host = { ...hostBase, sshPort: 22, sshKeyPath: "/tmp/missing", routes: { lab: { host: "127.0.0.1", port: 22 }, grokbot: null } };
    const first = jobs.create("scan", host);
    for (let i = 0; i < MAX_JOB_LINES + 25; i += 1) jobs.append(first.id, `line-${i}`);
    expect(jobs.get(first.id)?.lines).toHaveLength(MAX_JOB_LINES);
    expect(jobs.get(first.id)?.lines[0]).toBe("line-25");
    jobs.finish(first.id, "succeeded");

    for (let i = 0; i < MAX_FINISHED_JOBS; i += 1) {
      const job = jobs.create("scan", { ...host, id: `host-${i + 2}` });
      jobs.finish(job.id, "succeeded");
    }
    expect(jobs.get(first.id)).toBeUndefined();
  });

  it("rotates the live log after it grows past the size cap", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dhd-log-"));
    const live = new LiveLog(dir, 20);
    await live.append("first line that fills the cap");
    await live.append("second line after rotation");
    const current = await fs.readFile(path.join(dir, "live-session.log"), "utf8");
    const rotated = await fs.readFile(path.join(dir, "live-session.log.1"), "utf8");
    expect(rotated).toContain("first line");
    expect(current).toContain("second line");
  });

  it("sweeps expired dashboard sessions", () => {
    const auth = new AuthService("1234", "secret");
    const token = auth.issueSession();
    expect(auth.isValid(token)).toBe(true);
    expect(auth.sweepExpired(Date.now() + 13 * 60 * 60 * 1000)).toBe(1);
    expect(auth.isValid(token)).toBe(false);
  });
});

describe("ssh session pool", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  it("reuses one SSH connection for back-to-back tasks on the same host", async () => {
    let connections = 0;
    const hostKey = utils.generateKeyPairSync("ed25519").private;
    const userKey = utils.generateKeyPairSync("ed25519");
    const server = new Server({ hostKeys: [hostKey] }, (client) => {
      connections += 1;
      client.on("error", () => undefined);
      client.on("authentication", (ctx) => ctx.accept());
      client.on("ready", () => {
        client.on("session", (accept) => {
          const session = accept();
          session.on("exec", (acceptExec) => {
            const stream = acceptExec();
            stream.write("ok");
            stream.exit(0);
            stream.close();
          });
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => server.close());
    const port = (server.address() as net.AddressInfo).port;

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dhd-pool-"));
    const keyPath = path.join(dir, "id_ed25519");
    await fs.writeFile(keyPath, userKey.private);
    const dashboard = new DashboardStore(path.join(dir, "dashboard.json"));
    await dashboard.load();
    await dashboard.setSocks5({ enabled: false });
    const gateway = new SshGateway(dashboard, 1000, 5000, 5_000);
    cleanups.push(() => gateway.closePool());

    const host: FriendHost = {
      ...hostBase,
      sshKeyPath: keyPath,
      sshPort: port,
      routes: { lab: { host: "127.0.0.1", port }, grokbot: null },
    };

    const runEcho = (conn: { exec: (command: string, cb: (err: Error | undefined, stream?: { on: (event: string, listener: () => void) => void }) => void) => void }, command: string) =>
      new Promise<void>((resolve, reject) => {
        conn.exec(command, (err, stream) => {
          if (err || !stream) reject(err ?? new Error("no stream"));
          else {
            stream.on("data", () => undefined);
            stream.on("close", () => resolve());
          }
        });
      });

    await gateway.withSsh(host, (conn) => runEcho(conn, "echo one"));
    await gateway.withSsh(host, (conn) => runEcho(conn, "echo two"));

    expect(connections).toBe(1);
  });
});
