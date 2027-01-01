import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { Server, type Connection } from "ssh2";
import { enrollmentTokenValid, ENROLL_SSH_PORT, ENROLL_SSH_USER, type EnrollmentRequest } from "./enroll.js";
import type { ConnectivityStore } from "./settings.js";

const execFileAsync = promisify(execFile);

export async function ensureEnrollHostKey(keyPath: string): Promise<{ privateKey: string; publicKey: string }> {
  try {
    const privateKey = await fs.readFile(keyPath, "utf8");
    const publicKey = (await fs.readFile(`${keyPath}.pub`, "utf8")).trim();
    if (privateKey.includes("PRIVATE KEY") && publicKey.startsWith("ssh-")) return { privateKey, publicKey };
  } catch {
    // Generate below.
  }
  await fs.mkdir(path.dirname(keyPath), { recursive: true });
  await execFileAsync("ssh-keygen", ["-t", "ed25519", "-f", keyPath, "-N", "", "-C", "dhd-enroll", "-q"]);
  const privateKey = await fs.readFile(keyPath, "utf8");
  const publicKey = (await fs.readFile(`${keyPath}.pub`, "utf8")).trim();
  return { privateKey, publicKey };
}

/** Restricted enrollment SSH. Password is the enrollment token. Only `enroll` is accepted. */
export function startEnrollmentSsh(opts: {
  hostKeyPem: string;
  connectivity: ConnectivityStore;
  enroll: (body: EnrollmentRequest, ip: string) => Promise<unknown>;
  port?: number;
  host?: string;
}): Server {
  const server = new Server({ hostKeys: [opts.hostKeyPem] }, (client: Connection) => {
    let authed = false;
    const ip = String((client as unknown as { _sock?: { remoteAddress?: string } })._sock?.remoteAddress ?? "");
    client.on("authentication", (ctx) => {
      if (ctx.method !== "password" || ctx.username !== ENROLL_SSH_USER) {
        ctx.reject(["password"]);
        return;
      }
      if (!enrollmentTokenValid(opts.connectivity.get(), ctx.password)) {
        ctx.reject(["password"]);
        return;
      }
      authed = true;
      ctx.accept();
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec, reject, info) => {
          if (!authed || info.command.trim() !== "enroll") {
            reject();
            return;
          }
          const stream = acceptExec();
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
          stream.on("end", () => {
            void (async () => {
              try {
                const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as EnrollmentRequest;
                const result = await opts.enroll(body, ip);
                stream.write(`${JSON.stringify(result)}\n`);
                stream.exit(0);
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                stream.stderr.write(`${message}\n`);
                stream.exit(1);
              }
              stream.end();
            })();
          });
        });
        session.on("pty", (_acceptPty, reject) => reject());
        session.on("shell", (_acceptShell, reject) => reject());
      });
    });
    client.on("error", () => undefined);
  });
  const port = opts.port ?? ENROLL_SSH_PORT;
  server.listen(port, opts.host ?? "::", () => {
    console.log(`DHD enrollment SSH listening on [${opts.host ?? "::"}]:${port}`);
  });
  server.on("error", (err: Error) => {
    console.error("[enroll-ssh]", err.message);
  });
  return server;
}
