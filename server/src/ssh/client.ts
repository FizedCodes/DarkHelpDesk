import fs from "node:fs/promises";
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from "ssh2";
import type { FriendHost, SshRouteId } from "../types.js";
import { DashboardStore } from "../dashboard/store.js";
import { tcpProbe } from "../hosts/probe.js";
import { planRoutes, routeLabel, type RouteAttempt } from "./routes.js";

export interface SshTarget {
  host: string;
  port: number;
  username: string;
}

export interface ResolvedSsh {
  conn: Client;
  route: SshRouteId;
  endpointHost: string;
  endpointPort: number;
}

export class SshError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SshError";
  }
}

export async function loadPrivateKey(keyPath: string): Promise<Buffer> {
  try {
    return await fs.readFile(keyPath);
  } catch {
    throw new SshError(`Unable to read SSH private key at ${keyPath}`);
  }
}

export function connectSsh(target: SshTarget, privateKey: Buffer, timeoutMs = 15000): Promise<Client> {
  const conn = new Client();
  const config: ConnectConfig = {
    host: target.host,
    port: target.port,
    username: target.username,
    privateKey,
    readyTimeout: timeoutMs,
    keepaliveInterval: 10000,
  };

  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      conn.removeListener("ready", onReady);
      reject(new SshError(err.message));
    };
    const onReady = () => {
      conn.removeListener("error", onError);
      resolve(conn);
    };
    conn.once("ready", onReady);
    conn.once("error", onError);
    conn.connect(config);
  });
}

export async function withSsh<T>(
  host: FriendHost,
  fn: (conn: Client, route: SshRouteId) => Promise<T>,
  gateway?: SshGateway,
): Promise<T> {
  if (gateway) {
    return gateway.withSsh(host, fn);
  }
  const key = await loadPrivateKey(host.sshKeyPath);
  const conn = await connectSsh(
    { host: host.routes.lab.host, port: host.routes.lab.port, username: host.sshUsername },
    key,
  );
  try {
    return await fn(conn, "lab");
  } finally {
    conn.end();
  }
}

export class SshGateway {
  constructor(
    private readonly dashboard: DashboardStore,
    private readonly probeTimeoutMs: number,
    private readonly connectTimeoutMs = 15000,
  ) {}

  plan(host: FriendHost) {
    return planRoutes(host, this.dashboard.getRoute());
  }

  async resolveReachable(host: FriendHost): Promise<RouteAttempt> {
    const plan = this.plan(host);
    const errors: string[] = [];
    for (const attempt of plan.attempts) {
      const probe = await tcpProbe(attempt.endpoint.host, attempt.endpoint.port, this.probeTimeoutMs);
      if (probe.online) return attempt;
      errors.push(`${routeLabel(attempt.id)} ${attempt.endpoint.host}:${attempt.endpoint.port} (${probe.error ?? "unreachable"})`);
    }
    throw new SshError(`No SSH route reachable for ${host.name}: ${errors.join("; ")}`);
  }

  async connect(host: FriendHost): Promise<ResolvedSsh> {
    const key = await loadPrivateKey(host.sshKeyPath);
    const plan = this.plan(host);
    const errors: string[] = [];
    for (const attempt of plan.attempts) {
      const probe = await tcpProbe(attempt.endpoint.host, attempt.endpoint.port, this.probeTimeoutMs);
      if (!probe.online) {
        errors.push(`${routeLabel(attempt.id)} unreachable: ${probe.error ?? "TCP probe failed"}`);
        continue;
      }
      try {
        const conn = await connectSsh(
          { host: attempt.endpoint.host, port: attempt.endpoint.port, username: host.sshUsername },
          key,
          this.connectTimeoutMs,
        );
        return {
          conn,
          route: attempt.id,
          endpointHost: attempt.endpoint.host,
          endpointPort: attempt.endpoint.port,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`${routeLabel(attempt.id)} SSH failed: ${message}`);
      }
    }
    throw new SshError(`Unable to open SSH session to ${host.name}: ${errors.join("; ")}`);
  }

  async withSsh<T>(host: FriendHost, fn: (conn: Client, route: SshRouteId) => Promise<T>): Promise<T> {
    const resolved = await this.connect(host);
    try {
      return await fn(resolved.conn, resolved.route);
    } finally {
      resolved.conn.end();
    }
  }
}

export interface ExecOptions {
  timeoutMs?: number;
}

export function execCommand(
  conn: Client,
  command: string,
  options: ExecOptions = {},
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };
    try {
      conn.exec(command, (err, stream) => {
        if (err) {
          finish(() => reject(new SshError(err.message)));
          return;
        }
        let stdout = "";
        let stderr = "";
        if (options.timeoutMs && options.timeoutMs > 0) {
          timer = setTimeout(() => {
            finish(() => reject(new SshError(`Remote command timed out after ${options.timeoutMs} ms`)));
            stream.close();
          }, options.timeoutMs);
          timer.unref?.();
        }
        stream.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        stream.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        stream.on("error", (streamErr: Error) => finish(() => reject(new SshError(streamErr.message))));
        stream.on("close", (code: number | null) => {
          finish(() => resolve({ stdout, stderr, code }));
        });
      });
    } catch (err) {
      finish(() => reject(new SshError(err instanceof Error ? err.message : String(err))));
    }
  });
}

export function execStream(
  conn: Client,
  command: string,
  onLine: (line: string, stream: "stdout" | "stderr") => void,
): Promise<{ code: number | null }> {
  return new Promise((resolve, reject) => {
    conn.exec(command, (err, stream) => {
      if (err) {
        reject(new SshError(err.message));
        return;
      }
      attachLineReader(stream, "stdout", onLine);
      attachLineReader(stream.stderr, "stderr", onLine);
      stream.on("close", (code: number | null) => resolve({ code }));
    });
  });
}

function attachLineReader(
  stream: NodeJS.ReadableStream,
  which: "stdout" | "stderr",
  onLine: (line: string, stream: "stdout" | "stderr") => void,
): void {
  let buffer = "";
  stream.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString();
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() ?? "";
    for (const line of parts) onLine(line, which);
  });
  stream.on("end", () => {
    if (buffer.length > 0) onLine(buffer, which);
  });
}

export function openShell(
  conn: Client,
  cols: number,
  rows: number,
): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    conn.shell({ term: "xterm-256color", cols, rows }, (err, stream) => {
      if (err) {
        reject(new SshError(err.message));
        return;
      }
      resolve(stream);
    });
  });
}

export function openSftp(conn: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => {
      if (err) {
        reject(new SshError(err.message));
        return;
      }
      resolve(sftp);
    });
  });
}

export function sftpReaddir(sftp: SFTPWrapper, remotePath: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    sftp.readdir(remotePath, (err, list) => {
      if (err) {
        reject(new SshError(err.message));
        return;
      }
      resolve(list.map((item) => item.filename));
    });
  });
}

export function sftpDownload(sftp: SFTPWrapper, remotePath: string, localPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.fastGet(remotePath, localPath, (err) => {
      if (err) {
        reject(new SshError(err.message));
        return;
      }
      resolve();
    });
  });
}

export function encodePowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

export function powershellEncoded(script: string, extra = ""): string {
  return `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass ${extra} -EncodedCommand ${encodePowerShell(script)}`.replace(
    /\s+/g,
    " ",
  );
}
