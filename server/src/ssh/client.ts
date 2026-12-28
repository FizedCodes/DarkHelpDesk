import fs from "node:fs/promises";
import type { Socket } from "node:net";
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from "ssh2";
import type { FriendHost, Socks5Prefs, SshRouteId } from "../types.js";
import { DashboardStore } from "../dashboard/store.js";
import { sshBannerProbe } from "../hosts/probe.js";
import { pathLabel, planRoutes, type RouteAttempt } from "./routes.js";
import { sshKexAlgorithms } from "./kex.js";
import { socks5Connect } from "./socks.js";

export type SshConnectStageId = "socks" | "handshake" | "auth" | "shell";

export interface SshConnectProgress {
  stage: 1 | 2 | 3 | 4;
  total: 4;
  id: SshConnectStageId;
  label: string;
}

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

export interface ConnectOptions {
  keepaliveInterval?: number;
  keepaliveCountMax?: number;
  onSessionError?: (err: Error) => void;
  onProgress?: (progress: SshConnectProgress) => void;
  sock?: Socket;
}

const sshErrorLogAt = new Map<string, number>();
const SSH_ERROR_LOG_GAP_MS = 5000;

function logSessionError(target: SshTarget, err: Error): void {
  const key = `${target.username}@${target.host}:${target.port}:${err.message}`;
  const now = Date.now();
  if (now - (sshErrorLogAt.get(key) ?? 0) < SSH_ERROR_LOG_GAP_MS) return;
  sshErrorLogAt.set(key, now);
  console.warn(`[${new Date().toISOString()}] [ssh] ${target.username}@${target.host}:${target.port} session error: ${err.message}`);
}

/**
 * The client keeps a permanent 'error' listener for its whole life. ssh2 can
 * emit 'error' long after 'ready' (keepalive timeout when a friend PC drops,
 * ECONNRESET, a dead reverse tunnel), and an EventEmitter 'error' with no
 * listener crashes the whole Node process. After 'ready' the error ends just
 * this connection; ssh2 then emits 'close', which callers use for cleanup.
 */
export function connectSsh(target: SshTarget, privateKey: Buffer, timeoutMs = 15000, options: ConnectOptions = {}): Promise<Client> {
  const conn = new Client();
  const config: ConnectConfig = {
    host: target.host,
    port: target.port,
    username: target.username,
    privateKey,
    readyTimeout: timeoutMs,
    keepaliveInterval: options.keepaliveInterval ?? SSH_KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: options.keepaliveCountMax ?? SSH_KEEPALIVE_COUNT_MAX,
    sock: options.sock,
    algorithms: {
      kex: sshKexAlgorithms(),
    },
  };

  return new Promise((resolve, reject) => {
    let ready = false;
    conn.on("error", (err: Error) => {
      if (!ready) {
        conn.removeListener("ready", onReady);
        conn.end();
        reject(new SshError(err.message));
        return;
      }
      (options.onSessionError ?? ((e: Error) => logSessionError(target, e)))(err);
      conn.end();
    });
    conn.once("handshake", () => {
      options.onProgress?.({ stage: 3, total: 4, id: "auth", label: "Authenticating" });
    });
    const onReady = () => {
      ready = true;
      resolve(conn);
    };
    conn.once("ready", onReady);
    try {
      conn.connect(config);
    } catch (err) {
      reject(new SshError(err instanceof Error ? err.message : String(err)));
    }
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

interface PooledSsh {
  hostId: string;
  conn: Client;
  route: SshRouteId;
  refs: number;
  closed: boolean;
  idleTimer?: NodeJS.Timeout;
}

export const SSH_POOL_IDLE_MS = 30_000;
export const SSH_KEEPALIVE_INTERVAL_MS = 10_000;
export const SSH_KEEPALIVE_COUNT_MAX = 6;

export class SshGateway {
  private readonly pool = new Map<string, PooledSsh>();
  private readonly pending = new Map<string, Promise<PooledSsh>>();
  private readonly lanSeenAt = new Map<string, number>();
  private onConnected?: (host: FriendHost, conn: Client) => void;

  setOnConnected(hook: ((host: FriendHost, conn: Client) => void) | undefined): void {
    this.onConnected = hook;
  }

  private noteLanSession(host: FriendHost, conn: Client): void {
    if (host.connectionMode !== "lan" || !this.onConnected) return;
    const now = Date.now();
    if (now - (this.lanSeenAt.get(host.id) ?? 0) < 60_000) return;
    this.lanSeenAt.set(host.id, now);
    try {
      this.onConnected(host, conn);
    } catch {
      // Sliding expiry must not fail the SSH session that triggered it.
    }
  }

  constructor(
    private readonly dashboard: DashboardStore,
    private readonly probeTimeoutMs: number,
    private readonly connectTimeoutMs = 15000,
    private readonly poolIdleMs = SSH_POOL_IDLE_MS,
  ) {}

  plan(host: FriendHost) {
    return planRoutes(host, this.dashboard.getRoute(), this.dashboard.getSocks5());
  }

  pathLabel(): string {
    return pathLabel(this.dashboard.getSocks5().enabled);
  }

  hasLiveConnection(hostId: string): boolean {
    const pooled = this.pool.get(hostId);
    return Boolean(pooled && !pooled.closed);
  }

  async resolveReachable(host: FriendHost): Promise<RouteAttempt> {
    const plan = this.plan(host);
    const errors: string[] = [];
    for (const attempt of plan.attempts) {
      const probe = await probeAttempt(attempt, this.probeTimeoutMs);
      if (probe.online) return attempt;
      errors.push(`${describeAttempt(attempt)} (${probe.error ?? "unreachable"})`);
    }
    throw new SshError(`No SSH route reachable for ${host.name}: ${errors.join("; ")}`);
  }

  async connect(host: FriendHost, onProgress?: (progress: SshConnectProgress) => void): Promise<ResolvedSsh> {
    const key = await loadPrivateKey(host.sshKeyPath);
    const plan = this.plan(host);
    const errors: string[] = [];
    for (const attempt of plan.attempts) {
      const probe = await probeAttempt(attempt, this.probeTimeoutMs);
      if (!probe.online) {
        errors.push(`${describeAttempt(attempt)} unreachable: ${probe.error ?? "TCP probe failed"}`);
        continue;
      }
      try {
        const conn = await connectAttempt(attempt, host.sshUsername, key, this.connectTimeoutMs, onProgress);
        this.noteLanSession(host, conn);
        return {
          conn,
          route: attempt.id,
          endpointHost: attempt.endpoint.host,
          endpointPort: attempt.endpoint.port,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`${describeAttempt(attempt)} SSH failed: ${message}`);
      }
    }
    throw new SshError(`Unable to open SSH session to ${host.name}: ${errors.join("; ")}`);
  }

  async withSsh<T>(host: FriendHost, fn: (conn: Client, route: SshRouteId) => Promise<T>): Promise<T> {
    const pooled = await this.acquire(host);
    try {
      return await fn(pooled.conn, pooled.route);
    } finally {
      this.release(pooled);
    }
  }

  closePool(): void {
    for (const pooled of this.pool.values()) {
      if (pooled.idleTimer) clearTimeout(pooled.idleTimer);
      pooled.closed = true;
      pooled.conn.end();
    }
    this.pool.clear();
    this.pending.clear();
  }

  private async acquire(host: FriendHost): Promise<PooledSsh> {
    const existing = this.pool.get(host.id);
    if (existing && !existing.closed) {
      this.hold(existing);
      this.noteLanSession(host, existing.conn);
      return existing;
    }
    const inflight = this.pending.get(host.id);
    if (inflight) {
      const pooled = await inflight;
      if (!pooled.closed) {
        this.hold(pooled);
        return pooled;
      }
    }
    const creating = this.openPooled(host);
    this.pending.set(host.id, creating);
    try {
      return await creating;
    } finally {
      if (this.pending.get(host.id) === creating) this.pending.delete(host.id);
    }
  }

  private async openPooled(host: FriendHost): Promise<PooledSsh> {
    const resolved = await this.connect(host);
    const pooled: PooledSsh = {
      hostId: host.id,
      conn: resolved.conn,
      route: resolved.route,
      refs: 1,
      closed: false,
    };
    resolved.conn.on("close", () => {
      pooled.closed = true;
      if (pooled.idleTimer) clearTimeout(pooled.idleTimer);
      if (this.pool.get(host.id) === pooled) this.pool.delete(host.id);
    });
    this.pool.set(host.id, pooled);
    return pooled;
  }

  private hold(pooled: PooledSsh): void {
    pooled.refs += 1;
    if (pooled.idleTimer) {
      clearTimeout(pooled.idleTimer);
      pooled.idleTimer = undefined;
    }
  }

  private release(pooled: PooledSsh): void {
    pooled.refs = Math.max(0, pooled.refs - 1);
    if (pooled.closed || pooled.refs > 0) return;
    if (pooled.idleTimer) clearTimeout(pooled.idleTimer);
    pooled.idleTimer = setTimeout(() => {
      if (pooled.refs > 0 || pooled.closed) return;
      pooled.closed = true;
      if (this.pool.get(pooled.hostId) === pooled) this.pool.delete(pooled.hostId);
      pooled.conn.end();
    }, this.poolIdleMs);
    pooled.idleTimer.unref?.();
  }
}

/**
 * A command to run over `exec`, with an optional payload written to its stdin
 * and then EOF. Windows OpenSSH runs `exec` commands through `cmd.exe /c`,
 * which rejects command lines over 8,191 characters ("The command line is too
 * long."), so large payloads must travel over stdin, never the command line.
 */
export interface RemoteCommand {
  command: string;
  stdin?: string;
}

export const CMD_EXE_MAX_COMMAND_LINE = 8191;
/** Headroom for the `cmd.exe /c ` prefix and quoting sshd adds. */
export const MAX_REMOTE_COMMAND_LENGTH = 8000;

export interface ExecOptions {
  timeoutMs?: number;
  /** Receives the live channel, e.g. so a caller can cancel it. */
  onChannel?: (stream: ClientChannel) => void;
}

/** Default cap for remote commands that do not set their own timeout. */
export const DEFAULT_EXEC_TIMEOUT_MS = 60_000;

function toRemoteCommand(command: string | RemoteCommand): RemoteCommand {
  return typeof command === "string" ? { command } : command;
}

/**
 * Opens an exec channel, writes stdin (if any) then EOF, and settles exactly
 * once on exit, channel error, connection loss, or timeout. Every channel gets
 * an 'error' listener so a dying connection can never surface as an
 * unhandled 'error' event.
 */
function runExec(
  conn: Client,
  input: string | RemoteCommand,
  options: ExecOptions,
  attach: (stream: ClientChannel) => void,
): Promise<{ code: number | null }> {
  const cmd = toRemoteCommand(input);
  return new Promise((resolve, reject) => {
    if (cmd.command.length > MAX_REMOTE_COMMAND_LENGTH) {
      reject(
        new SshError(
          `Remote command line is ${cmd.command.length} characters; Windows cmd.exe allows ${CMD_EXE_MAX_COMMAND_LINE}. Send large scripts over stdin.`,
        ),
      );
      return;
    }
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let channel: ClientChannel | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      conn.removeListener("close", onConnClose);
      fn();
    };
    const onConnClose = () => finish(() => reject(new SshError("SSH connection closed before the remote command finished")));
    conn.once("close", onConnClose);
    try {
      conn.exec(cmd.command, (err, stream) => {
        if (err) {
          finish(() => reject(new SshError(err.message)));
          return;
        }
        channel = stream;
        stream.on("error", (streamErr: Error) => finish(() => reject(new SshError(streamErr.message))));
        stream.stderr.on("error", () => undefined);
        const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            finish(() => reject(new SshError(`Remote command timed out after ${timeoutMs} ms`)));
            channel?.close();
          }, timeoutMs);
          timer.unref?.();
        }
        attach(stream);
        options.onChannel?.(stream);
        stream.on("close", (code: number | null) => finish(() => resolve({ code: code ?? null })));
        if (cmd.stdin !== undefined) stream.end(cmd.stdin);
        else stream.end();
      });
    } catch (err) {
      finish(() => reject(new SshError(err instanceof Error ? err.message : String(err))));
    }
  });
}

export async function execCommand(
  conn: Client,
  command: string | RemoteCommand,
  options: ExecOptions = {},
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  let stdout = "";
  let stderr = "";
  const { code } = await runExec(conn, command, options, (stream) => {
    stream.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    stream.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
  });
  return { stdout, stderr, code };
}

export function execStream(
  conn: Client,
  command: string | RemoteCommand,
  onLine: (line: string, stream: "stdout" | "stderr") => void,
  options: ExecOptions = {},
): Promise<{ code: number | null }> {
  return runExec(conn, command, options, (stream) => {
    attachLineReader(stream, "stdout", onLine);
    attachLineReader(stream.stderr, "stderr", onLine);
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
    buffer = "";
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
      stream.on("error", () => undefined);
      stream.stderr.on("error", () => undefined);
      resolve(stream);
    });
  });
}

/**
 * Opens a direct-tcpip channel. `forwardOut` throws synchronously on a dead
 * connection and the remote side can refuse it ("connect failed: No route to
 * host"); both become a rejected promise for this one tunnel only.
 */
export function openForward(conn: Client, dstHost: string, dstPort: number, srcHost = "127.0.0.1"): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    try {
      conn.forwardOut(srcHost, 0, dstHost, dstPort, (err, stream) => {
        if (err || !stream) {
          reject(new SshError(err?.message ?? `Unable to open tunnel to ${dstHost}:${dstPort}`));
          return;
        }
        stream.on("error", () => undefined);
        resolve(stream);
      });
    } catch (err) {
      reject(new SshError(err instanceof Error ? err.message : String(err)));
    }
  });
}

/**
 * Windows VNC/WebRTC listeners are loopback-only, but some builds bind IPv4
 * `127.0.0.1` while others bind IPv6 `::1`. Try both so a same-LAN PC that
 * prefers IPv6 localhost still tunnels cleanly.
 */
export async function openLoopbackForward(conn: Client, dstPort: number): Promise<ClientChannel> {
  const errors: string[] = [];
  for (const host of ["127.0.0.1", "::1"] as const) {
    try {
      return await openForward(conn, host, dstPort, host === "::1" ? "::1" : "127.0.0.1");
    } catch (err) {
      errors.push(`${host}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new SshError(`Unable to open loopback tunnel to port ${dstPort} (${errors.join("; ")})`);
}

export function isTransientSshError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /timed out|ECONNRESET|ECONNREFUSED|EPIPE|connection closed|Not connected|socket hang up|read ECONNRESET/i.test(
    message,
  );
}

export function openSftp(conn: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => {
      if (err) {
        reject(new SshError(err.message));
        return;
      }
      sftp.on("error", () => undefined);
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

/**
 * Fixed stdin loader: reads the whole of stdin (base64 UTF-16LE, so it is
 * immune to the console code page and CRLF translation), then runs it as one
 * script block. Running it as a block (rather than `-Command -`, which feeds
 * stdin line by line like an interactive prompt) keeps multi-line statements,
 * `else` on its own line, here-strings, `throw` (exit 1) and `exit N` intact.
 */
/** Kill Session 0 powershell.exe if stdin never reaches EOF after a dropped SSH call. */
export const POWERSHELL_STDIN_WATCHDOG_MS = 20_000;

export const POWERSHELL_STDIN_LOADER =
  `$dhdStdinWatchdog = New-Object System.Threading.Timer([System.Threading.TimerCallback]{ [Environment]::Exit(124) }, $null, ${POWERSHELL_STDIN_WATCHDOG_MS}, -1)
try {
  $d=[Console]::In.ReadToEnd() -replace '\\s',''
} finally {
  if ($dhdStdinWatchdog) { $dhdStdinWatchdog.Dispose() }
}
& ([ScriptBlock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($d))))`;

const POWERSHELL_LOADER_COMMAND = `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand ${encodePowerShell(POWERSHELL_STDIN_LOADER)}`;

/**
 * Runs a PowerShell script of any size over `exec` without a temp file: the
 * command line is the short, constant loader (also safe when the remote
 * default shell is PowerShell, since it contains no quotes or `$` to expand)
 * and the script itself is streamed over stdin. Runs in the SSH session, so it
 * never creates a window on the friend's desktop.
 */
export const DEFAULT_POWERSHELL_WATCHDOG_MS = 65_000;

export function wrapPowerShellWatchdog(script: string, watchdogMs = DEFAULT_POWERSHELL_WATCHDOG_MS): string {
  const ms = Number.isFinite(watchdogMs) && watchdogMs > 0 ? Math.round(watchdogMs) : DEFAULT_POWERSHELL_WATCHDOG_MS;
  const { paramBlock, body } = splitPowerShellParamBlock(script);
  return `${paramBlock}$dhdUniversalWatchdog = New-Object System.Threading.Timer([System.Threading.TimerCallback]{ [Environment]::Exit(124) }, $null, ${ms}, -1)
try {
${body}
} finally {
  if ($dhdUniversalWatchdog) { $dhdUniversalWatchdog.Dispose() }
}`;
}

export function powershellWatchdogMs(timeoutMs: number): number {
  return timeoutMs > DEFAULT_POWERSHELL_WATCHDOG_MS ? timeoutMs + 10_000 : DEFAULT_POWERSHELL_WATCHDOG_MS;
}

export function powershellCommand(script: string, options: { watchdogMs?: number } = {}): RemoteCommand {
  return { command: POWERSHELL_LOADER_COMMAND, stdin: `${encodePowerShell(wrapPowerShellWatchdog(script, options.watchdogMs))}\n` };
}

function splitPowerShellParamBlock(script: string): { paramBlock: string; body: string } {
  const match = script.match(/^\s*param\s*\(/i);
  if (!match || match.index === undefined) return { paramBlock: "", body: script };
  const start = match.index + match[0].length - 1;
  let depth = 0;
  for (let i = start; i < script.length; i += 1) {
    const ch = script[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        const end = i + 1;
        const newline = script[end] === "\r" && script[end + 1] === "\n" ? 2 : script[end] === "\n" ? 1 : 0;
        return {
          paramBlock: `${script.slice(0, end + newline).replace(/^\s*/, "")}\n`,
          body: script.slice(end + newline),
        };
      }
    }
  }
  return { paramBlock: "", body: script };
}

export function decodePowerShellStdin(stdin: string): string {
  return Buffer.from(stdin.replace(/\s/g, ""), "base64").toString("utf16le");
}

export function describeAttempt(attempt: RouteAttempt): string {
  if (attempt.socks5?.enabled) {
    return `SOCKS5 ${attempt.socks5.host}:${attempt.socks5.port} → ${attempt.endpoint.host}:${attempt.endpoint.port}`;
  }
  return `Direct ${attempt.endpoint.host}:${attempt.endpoint.port}`;
}

export async function probeAttempt(
  attempt: RouteAttempt,
  timeoutMs: number,
): Promise<{ online: boolean; latencyMs: number | null; error: string | null }> {
  const { reachabilityProbe } = await import("./reachability.js");
  if (attempt.socks5?.enabled) {
    return sshBannerProbe(attempt.endpoint.host, attempt.endpoint.port, timeoutMs, attempt.socks5);
  }
  return reachabilityProbe(attempt.endpoint.host, attempt.endpoint.port, timeoutMs);
}

export async function connectAttempt(
  attempt: RouteAttempt,
  username: string,
  privateKey: Buffer,
  timeoutMs: number,
  onProgress?: (progress: SshConnectProgress) => void,
): Promise<Client> {
  let sock: Socket | undefined;
  if (attempt.socks5?.enabled) {
    onProgress?.({ stage: 1, total: 4, id: "socks", label: "Opening SOCKS5 tunnel" });
    sock = await socks5Connect(
      { host: attempt.socks5.host, port: attempt.socks5.port },
      { host: attempt.endpoint.host, port: attempt.endpoint.port },
      timeoutMs,
    );
  } else {
    onProgress?.({ stage: 1, total: 4, id: "socks", label: "Opening TCP connection" });
  }
  onProgress?.({ stage: 2, total: 4, id: "handshake", label: "SSH handshake" });
  try {
    return await connectSsh(
      { host: attempt.endpoint.host, port: attempt.endpoint.port, username },
      privateKey,
      timeoutMs,
      { sock, onProgress, keepaliveInterval: SSH_KEEPALIVE_INTERVAL_MS, keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX },
    );
  } catch (err) {
    sock?.destroy();
    throw err;
  }
}

export type { Socks5Prefs };
