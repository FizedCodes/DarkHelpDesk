import fs from "node:fs/promises";
import type { Socket } from "node:net";
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from "ssh2";
import type { FriendHost, Socks5Prefs, SshRouteId } from "../types.js";
import { DashboardStore } from "../dashboard/store.js";
import { sshBannerProbe } from "../hosts/probe.js";
import { attemptLabel, pathLabel, planRoutes, type RouteAttempt } from "./routes.js";
import { orderedPathTargets } from "../dc2/paths.js";
import { sshKexAlgorithms } from "./kex.js";
import { socks5Connect } from "./socks.js";
import {
  bindSshConnection,
  HostChannelPool,
  nextSshConnKey,
  sshChannelContext,
  sshConnectionBinding,
  unbindSshConnection,
  withChannelSlot,
  type SshLane,
} from "./channel-pool.js";
import {
  killRemoteRunScript,
  leakWarningNeeded,
  ORPHAN_REAPER_INTERVAL_MS,
  ORPHAN_REAPER_RATE_LIMIT_MS,
  ORPHAN_REAPER_SCRIPT,
  ORPHAN_REAPER_TIMEOUT_MS,
  parseOldCount,
  parseOwnedCount,
  parseReapedCount,
  shouldTriggerOrphanReaper,
} from "./reaper.js";
import {
  cachedRemoteTemp,
  newPowerShellRunId,
  openSftpRaw,
  powershellFileCommand,
  rememberRemoteTemp,
  remoteScriptPath,
  sftpMkdirIgnoreExists,
  sftpUnlinkIgnore,
  sftpWriteUtf8,
} from "./ps-file.js";

export {
  HostChannelPool,
  SSH_LONG_SLOTS,
  SSH_LONG_WAIT_MS,
  SSH_MAX_CONN_CHANNELS,
  SSH_MAX_HOST_CHANNELS,
  SSH_NORMAL_SLOTS,
  SSH_PRIORITY_SLOTS,
  SSH_QUICK_SLOTS,
  SSH_QUICK_WAIT_MS,
  SSH_RECOVERY_SLOTS,
} from "./channel-pool.js";
export {
  ORPHAN_REAPER_INTERVAL_MS,
  ORPHAN_REAPER_MIN_AGE_MS,
  ORPHAN_REAPER_RATE_LIMIT_MS,
  ORPHAN_REAPER_SCRIPT,
  parseReapedCount,
} from "./reaper.js";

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

export interface SshConnLogState {
  id: string;
  closingIntentionally: boolean;
}

const sshConnLogState = new WeakMap<Client, SshConnLogState>();

export function registerSshConnLog(conn: Client, id: string): SshConnLogState {
  const state = { id, closingIntentionally: false };
  sshConnLogState.set(conn, state);
  return state;
}

export function markSshClosingIntentionally(conn: Client): void {
  const state = sshConnLogState.get(conn);
  if (state) state.closingIntentionally = true;
}

export function sshSessionErrorLogLevel(conn: Client | undefined, err: Error): "debug" | "warn" {
  const state = conn ? sshConnLogState.get(conn) : undefined;
  if (state?.closingIntentionally && /ECONNRESET|EPIPE|connection closed|socket hang up/i.test(err.message)) {
    return "debug";
  }
  return "warn";
}

function logSessionError(target: SshTarget, err: Error, conn?: Client): void {
  const state = conn ? sshConnLogState.get(conn) : undefined;
  const connId = state?.id ?? "none";
  if (sshSessionErrorLogLevel(conn, err) === "debug") {
    console.debug(
      `[${new Date().toISOString()}] [ssh] conn=${connId} ${target.username}@${target.host}:${target.port} idle close: ${err.message}`,
    );
    return;
  }
  const key = `${target.username}@${target.host}:${target.port}:${err.message}`;
  const now = Date.now();
  if (now - (sshErrorLogAt.get(key) ?? 0) < SSH_ERROR_LOG_GAP_MS) return;
  sshErrorLogAt.set(key, now);
  console.warn(`[${new Date().toISOString()}] [ssh] conn=${connId} ${target.username}@${target.host}:${target.port} session error: ${err.message}`);
}

/**
 * The client keeps a permanent 'error' listener for its whole life. ssh2 can
 * emit 'error' long after 'ready' (keepalive timeout when a remote PC drops,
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
      (options.onSessionError ?? ((e: Error) => logSessionError(target, e, conn)))(err);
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

export interface WithSshOptions {
  /** High-priority lane: WebRTC, Console, user actions, orphan reaping. */
  priority?: boolean;
  /** Coalesce identical in-flight polls for the same host. */
  dedupeKey?: string;
}

export async function withSsh<T>(
  host: FriendHost,
  fn: (conn: Client, route: SshRouteId) => Promise<T>,
  gateway?: SshGateway,
  options?: WithSshOptions,
): Promise<T> {
  if (gateway) {
    return gateway.withSsh(host, fn, options);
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
  connKey: string;
  route: SshRouteId;
  refs: number;
  closed: boolean;
  idleTimer?: NodeJS.Timeout;
}

export interface HostLeakWarning {
  hostId: string;
  owned: number;
  old: number;
  at: string;
}

export const SSH_POOL_IDLE_MS = 30_000;
export const SSH_KEEPALIVE_INTERVAL_MS = 10_000;
export const SSH_KEEPALIVE_COUNT_MAX = 6;

export interface Dc2SshTarget {
  reverseSshPort: number;
  ipv4ReverseSshPort?: number;
  lanIp?: string;
  tailscaleIp?: string;
  zerotierIp?: string;
}

export class SshGateway {
  private readonly pool = new Map<string, PooledSsh[]>();
  private readonly pending = new Map<string, Promise<PooledSsh>>();
  private readonly lanSeenAt = new Map<string, number>();
  private readonly inflightPolls = new Map<string, Promise<unknown>>();
  private readonly reapAt = new Map<string, number>();
  private readonly reapInflight = new Map<string, Promise<void>>();
  private readonly reapTimers = new Map<string, NodeJS.Timeout>();
  private readonly leakWarnings = new Map<string, HostLeakWarning>();
  private readonly liveConns = new Map<string, Set<Client>>();
  readonly channels = new HostChannelPool();
  private onConnected?: (host: FriendHost, conn: Client) => void;
  private onPath?: (host: FriendHost, attempt: RouteAttempt) => void;
  private readonly lastPath = new Map<string, string>();

  leakWarning(hostId: string): HostLeakWarning | undefined {
    return this.leakWarnings.get(hostId);
  }

  setOnConnected(hook: ((host: FriendHost, conn: Client) => void) | undefined): void {
    this.onConnected = hook;
  }

  setOnPath(hook: ((host: FriendHost, attempt: RouteAttempt) => void) | undefined): void {
    this.onPath = hook;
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
    private dc2Lookup: ((hostId: string) => Promise<Dc2SshTarget | null>) | null = null,
  ) {}

  setDc2Lookup(lookup: (hostId: string) => Promise<Dc2SshTarget | null>): void {
    this.dc2Lookup = lookup;
  }

  plan(host: FriendHost) {
    return planRoutes(host, this.dashboard.getRoute(), this.dashboard.getSocks5());
  }

  pathLabel(): string {
    return pathLabel(this.dashboard.getSocks5().enabled);
  }

  hasLiveConnection(hostId: string): boolean {
    if ((this.pool.get(hostId) ?? []).some((pooled) => !pooled.closed)) return true;
    return (this.liveConns.get(hostId)?.size ?? 0) > 0;
  }

  async pathAttempts(host: FriendHost): Promise<RouteAttempt[]> {
    const target = this.dc2Lookup ? await this.dc2Lookup(host.id) : null;
    const ordered = orderedPathTargets(host, target);
    if (ordered.length) {
      const socks5 = this.dashboard.getSocks5();
      return ordered.map((item) => ({
        id: "lab" as const,
        endpoint: { host: item.host, port: item.port },
        via: item.leg,
        socks5: socks5.enabled && item.leg !== "ipv6-tunnel" && item.leg !== "ipv4-tunnel" ? socks5 : undefined,
      }));
    }
    return this.plan(host).attempts;
  }

  private notePath(host: FriendHost, attempt: RouteAttempt): void {
    const key = `${attempt.via ?? "direct"}:${attempt.endpoint.host}:${attempt.endpoint.port}`;
    const previous = this.lastPath.get(host.id);
    if (previous && previous !== key) {
      console.warn(`[${new Date().toISOString()}] [failover] ${host.name} ${previous} -> ${attemptLabel(attempt)} ${attempt.endpoint.host}:${attempt.endpoint.port}`);
    }
    this.lastPath.set(host.id, key);
    this.onPath?.(host, attempt);
  }

  async resolveReachable(host: FriendHost): Promise<RouteAttempt> {
    const attempts = await this.pathAttempts(host);
    const errors: string[] = [];
    for (const attempt of attempts) {
      const probe = await probeAttempt(attempt, this.probeTimeoutMs);
      if (probe.online) return attempt;
      errors.push(`${describeAttempt(attempt)} (${probe.error ?? "unreachable"})`);
    }
    throw new SshError(`No SSH route reachable for ${host.name}: ${errors.join("; ")}`);
  }

  async connect(host: FriendHost, onProgress?: (progress: SshConnectProgress) => void): Promise<ResolvedSsh> {
    const key = await loadPrivateKey(host.sshKeyPath);
    const attempts = await this.pathAttempts(host);
    const errors: string[] = [];
    for (const attempt of attempts) {
      const probe = await probeAttempt(attempt, this.probeTimeoutMs);
      if (!probe.online) {
        errors.push(`${describeAttempt(attempt)} unreachable: ${probe.error ?? "TCP probe failed"}`);
        continue;
      }
      try {
        const conn = await connectAttempt(attempt, host.sshUsername, key, this.connectTimeoutMs, onProgress);
        this.bindConnection(host, conn, "long");
        this.noteLanSession(host, conn);
        this.notePath(host, attempt);
        this.scheduleReap(host);
        this.armPeriodicReap(host);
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

  async withSsh<T>(host: FriendHost, fn: (conn: Client, route: SshRouteId) => Promise<T>, options: WithSshOptions = {}): Promise<T> {
    if (options.dedupeKey) {
      const key = `${host.id}:${options.dedupeKey}`;
      const existing = this.inflightPolls.get(key);
      if (existing) return existing as Promise<T>;
      const pending = this.runWithSsh(host, fn, options).finally(() => {
        if (this.inflightPolls.get(key) === pending) this.inflightPolls.delete(key);
      });
      this.inflightPolls.set(key, pending);
      return pending;
    }
    return this.runWithSsh(host, fn, options);
  }

  closePool(): void {
    for (const list of this.pool.values()) {
      for (const pooled of list) {
        if (pooled.idleTimer) clearTimeout(pooled.idleTimer);
        pooled.closed = true;
        unbindSshConnection(pooled.conn);
        pooled.conn.end();
      }
    }
    this.pool.clear();
    this.pending.clear();
    this.inflightPolls.clear();
    for (const timer of this.reapTimers.values()) clearInterval(timer);
    this.reapTimers.clear();
    this.channels.close();
  }

  scheduleReap(host: FriendHost): void {
    void this.reapOrphans(host);
  }

  async reapOrphans(host: FriendHost): Promise<number> {
    const inflight = this.reapInflight.get(host.id);
    if (inflight) {
      await inflight;
      return 0;
    }
    const last = this.reapAt.get(host.id) ?? 0;
    if (Date.now() - last < ORPHAN_REAPER_RATE_LIMIT_MS) return 0;
    this.reapAt.set(host.id, Date.now());
    const run = this.runReap(host);
    this.reapInflight.set(host.id, run.then(() => undefined, () => undefined));
    try {
      return await run;
    } finally {
      this.reapInflight.delete(host.id);
    }
  }

  private async runWithSsh<T>(
    host: FriendHost,
    fn: (conn: Client, route: SshRouteId) => Promise<T>,
    options: WithSshOptions,
  ): Promise<T> {
    const lane: SshLane = options.priority ? "long" : "quick";
    let pooled = await this.acquire(host, lane);
    try {
      return await sshChannelContext.run({ hostId: host.id, connKey: pooled.connKey, lane, pool: this.channels }, () =>
        fn(pooled.conn, pooled.route),
      );
    } catch (err) {
      if (shouldTriggerOrphanReaper(err)) this.scheduleReap(host);
      if (!isChannelOpenFailure(err) && !isTransientSshError(err) && !pooled.closed) throw err;
      this.dropPooled(pooled);
      this.release(pooled);
      pooled = await this.acquire(host, lane);
      try {
        return await sshChannelContext.run({ hostId: host.id, connKey: pooled.connKey, lane, pool: this.channels }, () =>
          fn(pooled.conn, pooled.route),
        );
      } catch (retryErr) {
        if (shouldTriggerOrphanReaper(retryErr)) this.scheduleReap(host);
        if (isChannelOpenFailure(retryErr)) {
          throw new SshError(`SSH channel open failed for ${host.name}; retry the action`);
        }
        throw retryErr;
      }
    } finally {
      this.release(pooled);
    }
  }

  private async runReap(host: FriendHost): Promise<number> {
    try {
      const result = await this.withSsh(
        host,
        (conn) =>
          execCommand(conn, powershellCommand(ORPHAN_REAPER_SCRIPT), {
            timeoutMs: ORPHAN_REAPER_TIMEOUT_MS,
            lane: "recovery",
            reap: true,
          }),
        { priority: true },
      );
      const text = `${result.stdout}\n${result.stderr}`;
      const reaped = parseReapedCount(text);
      const owned = parseOwnedCount(text);
      const old = parseOldCount(text);
      if (reaped > 0) {
        console.warn(
          `[${new Date().toISOString()}] [ssh] reaped ${reaped} orphaned Session-0 PowerShell process(es) on ${host.name}`,
        );
      }
      if (leakWarningNeeded(owned, old)) {
        this.leakWarnings.set(host.id, { hostId: host.id, owned, old, at: new Date().toISOString() });
        console.warn(
          `[${new Date().toISOString()}] [ssh] leak guard: ${owned} DHD-owned process(es) on ${host.name} (${old} older than 3 min)`,
        );
      } else {
        this.leakWarnings.delete(host.id);
      }
      return reaped;
    } catch {
      return 0;
    }
  }

  private bindConnection(host: FriendHost, conn: Client, lane: SshLane): string {
    const connKey = nextSshConnKey();
    bindSshConnection(conn, { hostId: host.id, connKey, lane, pool: this.channels });
    const set = this.liveConns.get(host.id) ?? new Set<Client>();
    set.add(conn);
    this.liveConns.set(host.id, set);
    conn.on("close", () => {
      unbindSshConnection(conn);
      const live = this.liveConns.get(host.id);
      live?.delete(conn);
      if (live && live.size === 0) this.liveConns.delete(host.id);
    });
    return connKey;
  }

  private armPeriodicReap(host: FriendHost): void {
    if (this.reapTimers.has(host.id)) return;
    const timer = setInterval(() => {
      if (!this.hasLiveConnection(host.id)) {
        clearInterval(timer);
        this.reapTimers.delete(host.id);
        return;
      }
      void this.reapOrphans(host);
    }, ORPHAN_REAPER_INTERVAL_MS);
    timer.unref?.();
    this.reapTimers.set(host.id, timer);
  }

  private dropPooled(pooled: PooledSsh): void {
    pooled.closed = true;
    markSshClosingIntentionally(pooled.conn);
    if (pooled.idleTimer) clearTimeout(pooled.idleTimer);
    const list = (this.pool.get(pooled.hostId) ?? []).filter((item) => item !== pooled);
    if (list.length > 0) this.pool.set(pooled.hostId, list);
    else this.pool.delete(pooled.hostId);
    unbindSshConnection(pooled.conn);
    try {
      pooled.conn.end();
    } catch {
      // The replacement connection is opened by the retry path.
    }
  }

  private livePooled(hostId: string): PooledSsh[] {
    return (this.pool.get(hostId) ?? []).filter((pooled) => !pooled.closed);
  }

  private async acquire(host: FriendHost, lane: SshLane = "quick"): Promise<PooledSsh> {
    const existing = this.livePooled(host.id).find((pooled) => this.channels.hasCapacity(pooled.connKey, lane));
    if (existing) {
      this.hold(existing);
      this.noteLanSession(host, existing.conn);
      return existing;
    }
    const inflight = this.pending.get(host.id);
    if (inflight && this.livePooled(host.id).length === 0) {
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
    const binding = sshConnectionBinding(resolved.conn);
    const pooled: PooledSsh = {
      hostId: host.id,
      conn: resolved.conn,
      connKey: binding?.connKey ?? nextSshConnKey(),
      route: resolved.route,
      refs: 1,
      closed: false,
    };
    registerSshConnLog(pooled.conn, pooled.connKey);
    resolved.conn.on("close", () => {
      pooled.closed = true;
      if (pooled.idleTimer) clearTimeout(pooled.idleTimer);
      const list = (this.pool.get(host.id) ?? []).filter((item) => item !== pooled);
      if (list.length > 0) this.pool.set(host.id, list);
      else this.pool.delete(host.id);
      unbindSshConnection(resolved.conn);
    });
    this.pool.set(host.id, [...this.livePooled(host.id), pooled]);
    this.scheduleReap(host);
    this.armPeriodicReap(host);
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
      markSshClosingIntentionally(pooled.conn);
      const list = (this.pool.get(pooled.hostId) ?? []).filter((item) => item !== pooled);
      if (list.length > 0) this.pool.set(pooled.hostId, list);
      else this.pool.delete(pooled.hostId);
      console.debug(`[${new Date().toISOString()}] [ssh] conn=${pooled.connKey} idle pool close`);
      pooled.conn.end();
    }, this.poolIdleMs);
    pooled.idleTimer.unref?.();
  }
}

/**
 * A command to run over `exec`, with an optional payload written to its stdin
 * and then EOF. Windows OpenSSH runs `exec` commands through `cmd.exe /c`,
 * which rejects command lines over 8,191 characters ("The command line is too
 * long."), so large scripts are uploaded over SFTP and launched with -File.
 */
export interface RemoteCommand {
  command: string;
  stdin?: string;
  scriptBody?: string;
  runId?: string;
  remoteFile?: boolean;
}

export const CMD_EXE_MAX_COMMAND_LINE = 8191;
/** Headroom for the `cmd.exe /c ` prefix and quoting sshd adds. */
export const MAX_REMOTE_COMMAND_LENGTH = 8000;

export interface ExecOptions {
  timeoutMs?: number;
  /** Receives the live channel, e.g. so a caller can cancel it. */
  onChannel?: (stream: ClientChannel) => void;
  /** Use a reserved priority slot instead of a normal poll slot. */
  priority?: boolean;
  /** Explicit channel lane. Recovery is reserved for reaper/kill. */
  lane?: SshLane;
  /** Internal: orphan reaper must not trigger another reap. */
  reap?: boolean;
  /** Internal: skip remote tree-kill (used by the kill command itself). */
  skipKill?: boolean;
}

export function isChannelOpenFailure(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /Channel open failure/i.test(message);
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
          `Remote command line is ${cmd.command.length} characters; Windows cmd.exe allows ${CMD_EXE_MAX_COMMAND_LINE}. Upload large scripts over SFTP.`,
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
    const destroyChannel = () => {
      if (!channel) return;
      try {
        channel.end();
      } catch {
        // Channel may already be gone after a drop.
      }
      try {
        channel.close();
      } catch {
        // Channel may already be gone after a drop.
      }
      try {
        (channel as ClientChannel & { destroy?: () => void }).destroy?.();
      } catch {
        // ssh2 Channel.destroy is optional.
      }
    };
    const onConnClose = () =>
      finish(() => {
        destroyChannel();
        reject(new SshError("SSH connection closed before the remote command finished"));
      });
    conn.once("close", onConnClose);
    try {
      conn.exec(cmd.command, (err, stream) => {
        if (err) {
          finish(() => reject(new SshError(err.message)));
          return;
        }
        channel = stream;
        stream.on("error", (streamErr: Error) =>
          finish(() => {
            destroyChannel();
            reject(new SshError(streamErr.message));
          }),
        );
        stream.stderr.on("error", () => undefined);
        const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            finish(() => reject(new SshError(`Remote command timed out after ${timeoutMs} ms`)));
            destroyChannel();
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

const inflightExec = new Map<string, Promise<{ stdout: string; stderr: string; code: number | null }>>();

export async function execCommand(
  conn: Client,
  command: string | RemoteCommand,
  options: ExecOptions = {},
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const ctx = sshChannelContext.getStore();
  const dedupeKey =
    ctx && !options.reap
      ? `${ctx.hostId}:${typeof command === "string" ? command : `${command.command}\n${command.stdin ?? ""}`}`
      : undefined;
  if (dedupeKey) {
    const existing = inflightExec.get(dedupeKey);
    if (existing) return existing;
  }
  const lane: SshLane | undefined = options.lane ?? (options.priority ? "long" : undefined);
  const pending = withChannelSlot(conn, lane, async () => {
    const prepared = await prepareRemoteCommand(conn, command);
    try {
      let stdout = "";
      let stderr = "";
      const { code } = await runExec(conn, prepared.command, options, (stream) => {
        stream.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        stream.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
      });
      return { stdout, stderr: cleanClixml(stderr), code };
    } catch (err) {
      if (!options.skipKill && prepared.runId && isTimeoutOrChannelError(err)) {
        await killRemoteRun(conn, prepared.runId).catch(() => undefined);
      }
      throw err;
    } finally {
      if (prepared.remotePath) await deleteRemoteScript(conn, prepared.remotePath).catch(() => undefined);
    }
  });
  if (!dedupeKey) return pending;
  inflightExec.set(dedupeKey, pending);
  try {
    return await pending;
  } finally {
    if (inflightExec.get(dedupeKey) === pending) inflightExec.delete(dedupeKey);
  }
}

const CLIXML_HEX = /_x([0-9A-Fa-f]{4})_/g;

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Strip PowerShell CLIXML progress/error wrappers so `#< CLIXML` never reaches the UI. */
export function cleanClixml(text: string): string {
  if (!text) return "";
  let value = text.replace(CLIXML_HEX, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  const errors: string[] = [];
  const errorRe = /<S\s+S="Error">([\s\S]*?)<\/S>/gi;
  let match: RegExpExecArray | null;
  while ((match = errorRe.exec(value))) {
    errors.push(decodeXmlEntities(match[1] ?? ""));
  }
  if (errors.length > 0) {
    return errors.join("").replace(/\r\n/g, "\n").trim();
  }
  value = value.replace(/#<\s*CLIXML\s*/gi, "");
  value = value.replace(/<Objs\b[\s\S]*?<\/Objs>/gi, "");
  return decodeXmlEntities(value).replace(/\r\n/g, "\n").trim();
}

export function execStream(
  conn: Client,
  command: string | RemoteCommand,
  onLine: (line: string, stream: "stdout" | "stderr") => void,
  options: ExecOptions = {},
): Promise<{ code: number | null }> {
  const lane: SshLane | undefined = options.lane ?? (options.priority ? "long" : undefined);
  return withChannelSlot(conn, lane, async () => {
    const prepared = await prepareRemoteCommand(conn, command);
    try {
      return await runExec(conn, prepared.command, options, (stream) => {
        attachLineReader(stream, "stdout", onLine);
        attachLineReader(stream.stderr, "stderr", onLine);
      });
    } catch (err) {
      if (!options.skipKill && prepared.runId && isTimeoutOrChannelError(err)) {
        await killRemoteRun(conn, prepared.runId).catch(() => undefined);
      }
      throw err;
    } finally {
      if (prepared.remotePath) await deleteRemoteScript(conn, prepared.remotePath).catch(() => undefined);
    }
  });
}

function isTimeoutOrChannelError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /timed out|connection closed|Channel open|Not connected|ECONNRESET/i.test(message);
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

async function holdChannelSlot(conn: Client, lane: SshLane | undefined): Promise<() => void> {
  const ctx = sshChannelContext.getStore();
  const binding = sshConnectionBinding(conn);
  const pool = ctx?.pool ?? binding?.pool;
  const connKey = ctx?.connKey ?? binding?.connKey;
  if (!pool || !connKey) return () => undefined;
  const chosen = lane ?? ctx?.lane ?? binding?.lane ?? "quick";
  return pool.acquire(connKey, chosen);
}

function releaseOnClose(stream: { on: (event: string, listener: () => void) => void }, release: () => void): void {
  let released = false;
  const done = () => {
    if (released) return;
    released = true;
    release();
  };
  stream.on("close", done);
  stream.on("end", done);
}

export function openShell(
  conn: Client,
  cols: number,
  rows: number,
): Promise<ClientChannel> {
  return (async () => {
    const release = await holdChannelSlot(conn, "long");
    try {
      const stream = await new Promise<ClientChannel>((resolve, reject) => {
        conn.shell({ term: "xterm-256color", cols, rows }, (err, channel) => {
          if (err) {
            reject(new SshError(err.message));
            return;
          }
          channel.on("error", () => undefined);
          channel.stderr.on("error", () => undefined);
          resolve(channel);
        });
      });
      releaseOnClose(stream, release);
      return stream;
    } catch (err) {
      release();
      throw err;
    }
  })();
}

/**
 * Opens a direct-tcpip channel. `forwardOut` throws synchronously on a dead
 * connection and the remote side can refuse it ("connect failed: No route to
 * host"); both become a rejected promise for this one tunnel only.
 */
export function openForward(conn: Client, dstHost: string, dstPort: number, srcHost = "127.0.0.1"): Promise<ClientChannel> {
  return (async () => {
    const release = await holdChannelSlot(conn, "long");
    try {
      const stream = await new Promise<ClientChannel>((resolve, reject) => {
        try {
          conn.forwardOut(srcHost, 0, dstHost, dstPort, (err, channel) => {
            if (err || !channel) {
              reject(new SshError(err?.message ?? `Unable to open tunnel to ${dstHost}:${dstPort}`));
              return;
            }
            channel.on("error", () => undefined);
            resolve(channel);
          });
        } catch (err) {
          reject(new SshError(err instanceof Error ? err.message : String(err)));
        }
      });
      releaseOnClose(stream, release);
      return stream;
    } catch (err) {
      release();
      throw err;
    }
  })();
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
  return (async () => {
    const release = await holdChannelSlot(conn, "long");
    try {
      const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
        conn.sftp((err, wrapper) => {
          if (err) {
            reject(new SshError(err.message));
            return;
          }
          wrapper.on("error", () => undefined);
          resolve(wrapper);
        });
      });
      const originalEnd = sftp.end.bind(sftp);
      sftp.end = (() => {
        release();
        return originalEnd();
      }) as typeof sftp.end;
      sftp.on("close", release);
      return sftp;
    } catch (err) {
      release();
      throw err;
    }
  })();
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

/** UTF-16LE base64 payloads at or under this size go on the command line. */
export const POWERSHELL_DIRECT_B64_LIMIT = 6000;

const POWERSHELL_DIRECT_PREFIX =
  "powershell.exe -InputFormat None -NoProfile -NonInteractive -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand ";

/**
 * Runs a PowerShell script over `exec`. Short scripts go straight on
 * `-EncodedCommand` with stdin closed immediately. Larger scripts are uploaded
 * over SFTP to `%TEMP%\dhd\DHD-<id>.ps1` and launched with `-File`.
 */
export const DEFAULT_POWERSHELL_WATCHDOG_MS = 65_000;

export function wrapPowerShellWatchdog(script: string, _watchdogMs = DEFAULT_POWERSHELL_WATCHDOG_MS): string {
  // Node-side execCommand timeout kills the SSH child. Never register a
  // PowerShell ScriptBlock on a .NET timer thread (Windows PowerShell 5.1
  // throws PSInvalidOperation in ScriptBlock.GetContextFromTLS).
  return script;
}

export function powershellWatchdogMs(timeoutMs: number): number {
  return timeoutMs > DEFAULT_POWERSHELL_WATCHDOG_MS ? timeoutMs + 10_000 : DEFAULT_POWERSHELL_WATCHDOG_MS;
}

export function powershellCommand(script: string, options: { watchdogMs?: number } = {}): RemoteCommand {
  const runId = newPowerShellRunId();
  const body = wrapPowerShellWatchdog(script, options.watchdogMs);
  const encoded = encodePowerShell(body);
  const direct = `${POWERSHELL_DIRECT_PREFIX}${encoded}`;
  if (encoded.length <= POWERSHELL_DIRECT_B64_LIMIT && direct.length <= MAX_REMOTE_COMMAND_LENGTH) {
    return { command: `cmd.exe /c "title ${runId}&& ${direct}"`, runId };
  }
  const fileName = `${runId}.ps1`;
  return {
    command: powershellFileCommand(`%TEMP%\\dhd\\${fileName}`),
    scriptBody: body,
    runId,
    remoteFile: true,
  };
}

export function decodePowerShellStdin(stdin: string): string {
  return Buffer.from(stdin.replace(/\s/g, ""), "base64").toString("utf16le");
}

export function decodeRemotePowerShell(command: string | RemoteCommand, stdin = ""): string {
  const remote = typeof command === "string" ? { command, stdin } : command;
  if (remote.scriptBody) return remote.scriptBody;
  const match = remote.command.match(/-EncodedCommand ([A-Za-z0-9+/=]+)/);
  if (!match) return remote.command;
  return Buffer.from(match[1], "base64").toString("utf16le");
}

async function resolveRemoteTemp(conn: Client): Promise<string> {
  const cached = cachedRemoteTemp(conn);
  if (cached) return cached;
  let stdout = "";
  await runExec(conn, powershellCommand("Write-Output $env:TEMP"), { timeoutMs: 15_000, skipKill: true }, (stream) => {
    stream.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
  });
  const temp = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^[A-Za-z]:\\/.test(line));
  if (!temp) throw new SshError("Unable to resolve remote %TEMP% for script upload");
  rememberRemoteTemp(conn, temp);
  return temp;
}

async function prepareRemoteCommand(
  conn: Client,
  input: string | RemoteCommand,
): Promise<{ command: string | RemoteCommand; runId?: string; remotePath?: string }> {
  const remote = toRemoteCommand(input);
  if (!remote.remoteFile || !remote.scriptBody || !remote.runId) {
    return { command: remote, runId: remote.runId };
  }
  const temp = await resolveRemoteTemp(conn);
  const dir = `${temp.replace(/[\\/]+$/, "")}\\dhd`;
  const remotePath = remoteScriptPath(temp, `${remote.runId}.ps1`);
  const sftp = await openSftpRaw(conn);
  try {
    await sftpMkdirIgnoreExists(sftp, dir);
    await sftpWriteUtf8(sftp, remotePath, remote.scriptBody);
  } finally {
    sftp.end();
  }
  return { command: { command: powershellFileCommand(remotePath) }, runId: remote.runId, remotePath };
}

async function deleteRemoteScript(conn: Client, remotePath: string): Promise<void> {
  const sftp = await openSftpRaw(conn);
  try {
    await sftpUnlinkIgnore(sftp, remotePath);
  } finally {
    sftp.end();
  }
}

async function killRemoteRun(conn: Client, runId: string): Promise<void> {
  await withChannelSlot(conn, "recovery", async () => {
    await runExec(
      conn,
      powershellCommand(killRemoteRunScript(runId)),
      { timeoutMs: 15_000, skipKill: true, reap: true, lane: "recovery" },
      () => undefined,
    );
  });
}

export function describeAttempt(attempt: RouteAttempt): string {
  if (attempt.socks5?.enabled) {
    return `SOCKS5 ${attempt.socks5.host}:${attempt.socks5.port} → ${attempt.endpoint.host}:${attempt.endpoint.port}`;
  }
  if (attempt.via === "ipv6-tunnel") {
    return `IPv6 tunnel ${attempt.endpoint.host}:${attempt.endpoint.port}`;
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
  // Reverse-tunnel endpoints live on Lab loopback. ICMP to 127.0.0.1 would
  // succeed even when the IPv6 tunnel is down, so require an SSH banner.
  if (attempt.via === "ipv6-tunnel" || attempt.via === "ipv4-tunnel") {
    return sshBannerProbe(attempt.endpoint.host, attempt.endpoint.port, timeoutMs);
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
