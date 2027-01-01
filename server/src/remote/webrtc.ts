import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Client } from "ssh2";
import type { FriendHost } from "../types.js";
import { execCommand, isTransientSshError, openLoopbackForward, powershellCommand, powershellWatchdogMs, SshGateway } from "../ssh/client.js";
import { queryRemoteMonitors } from "./vnc.js";
import { withSftp, sftpWriteFile } from "./sftp.js";
import { encodeJson, PacketReader, PacketType, WEBRTC_PORT, type StreamerMessage } from "./webrtc-protocol.js";
import type { MonitorBounds } from "./monitors.js";
import { createHostPromiseGate } from "./hostGate.js";
import { readFeatureFlags, streamerFlagArgs, type FeatureFlags } from "./feature-flags.js";

const REMOTE_DIR_NAME = "DarkHelpDesk-WebRTC";
const REMOTE_DIR_PS = `(Join-Path ([IO.Path]::GetTempPath()) '${REMOTE_DIR_NAME}')`;
const TASK_PREFIX = "DHDWebRTC";
const FIREWALL_PREFIX = "DarkHelpDesk-WebRTC";
const START_TIMEOUT_MS = 90_000;
const CLEANUP_TIMEOUT_MS = 60_000;
const SETUP_TIMEOUT_MS = 45_000;
const DEFAULT_ATTACH_TIMEOUT_MS = 90_000;
const DEFAULT_IDLE_TIMEOUT_MS = 180_000;

export interface WebrtcToolsStatus {
  ready: boolean;
  dir: string;
  binary: string | null;
  hint: string;
}

export interface WebrtcSession {
  id: string;
  hostId: string;
  taskName: string;
  monitors: MonitorBounds[];
  conn: Client;
  startedAt: string;
  flags?: FeatureFlags;
}

interface LiveWebrtcSession extends WebrtcSession {
  host: FriendHost;
  attached: boolean;
  attachTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  viewers: number;
}

export async function inspectWebrtcTools(dir: string): Promise<WebrtcToolsStatus> {
  const binary = path.join(dir, "dhd-webrtc.exe");
  try {
    await fs.access(binary);
    return { ready: true, dir, binary, hint: `Using dhd-webrtc.exe from ${dir}` };
  } catch {
    return {
      ready: false,
      dir,
      binary: null,
      hint: `Build the portable streamer into ${dir} on Lab. See tools/webrtc/README.md.`,
    };
  }
}

export type WebrtcStageReporter = (
  stage: "tools" | "connect" | "cleanup" | "upload" | "service" | "monitors" | "tunnel" | "viewer",
  extra?: { label?: string },
) => void;

function webrtcLog(message: string): void {
  console.warn(`[${new Date().toISOString()}] [webrtc] ${message}`);
}

export class WebrtcSessionManager {
  private readonly sessions = new Map<string, LiveWebrtcSession>();
  private readonly attachTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly recoveries = new Map<string, Promise<WebrtcSession | undefined>>();
  private readonly starts = createHostPromiseGate<WebrtcSession>();
  private readonly watchers = new Map<string, { conn: Client; onClose: () => void; onError: (err: Error) => void }>();

  constructor(
    private readonly ssh: SshGateway,
    private readonly toolsDir: string,
    options: { attachTimeoutMs?: number; idleTimeoutMs?: number } = {},
  ) {
    this.attachTimeoutMs = options.attachTimeoutMs ?? DEFAULT_ATTACH_TIMEOUT_MS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  }

  get(id: string): WebrtcSession | undefined {
    return this.sessions.get(id);
  }

  list(): WebrtcSession[] {
    return [...this.sessions.values()];
  }

  sessionForHost(hostId: string): WebrtcSession | undefined {
    return [...this.sessions.values()].find((session) => session.hostId === hostId);
  }

  markAttached(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.attached = true;
    session.viewers += 1;
    if (session.attachTimer) clearTimeout(session.attachTimer);
    session.attachTimer = undefined;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }

  markDetached(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.viewers = Math.max(0, session.viewers - 1);
    if (session.viewers > 0 || this.idleTimeoutMs <= 0) return;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (!this.sessions.has(id)) return;
      const live = this.sessions.get(id);
      if (!live || live.viewers > 0) return;
      void this.stop(id);
    }, this.idleTimeoutMs);
    session.idleTimer.unref?.();
  }

  async start(host: FriendHost, onStage?: WebrtcStageReporter, lowData = false, flags: FeatureFlags = readFeatureFlags()): Promise<WebrtcSession> {
    onStage?.("tools");
    const tools = await inspectWebrtcTools(this.toolsDir);
    if (!tools.ready || !tools.binary) {
      throw Object.assign(new Error(tools.hint), { status: 409, tools });
    }
    const existing = [...this.sessions.values()].find((session) => session.hostId === host.id);
    if (existing) {
      const stale = await this.runningStreamerMismatch(host, tools.binary);
      const flagsChanged = streamerFlagArgs(existing.flags ?? readFeatureFlags()) !== streamerFlagArgs(flags);
      if (stale || flagsChanged) {
        onStage?.("upload", { label: stale ? "Replacing the running streamer with the Lab binary" : "Restarting the streamer with session flags" });
        await this.stop(existing.id);
      } else {
        onStage?.("viewer", { label: "Reusing the live WebRTC session" });
        return existing;
      }
    }
    return this.starts.run(host.id, () => this.startOnce(host, tools.binary!, onStage, lowData, flags));
  }

  async labBinaryHash(): Promise<string | null> {
    const tools = await inspectWebrtcTools(this.toolsDir);
    if (!tools.binary) return null;
    const data = await fs.readFile(tools.binary);
    return createHash("sha256").update(data).digest("hex");
  }

  private async runningStreamerMismatch(host: FriendHost, binary: string): Promise<boolean> {
    try {
      const resolved = await this.ssh.connect(host);
      try {
        const cached = await remoteCacheMatches(resolved.conn, binary);
        return !cached;
      } finally {
        resolved.conn.end();
      }
    } catch {
      return true;
    }
  }

  private async startOnce(host: FriendHost, binary: string, onStage?: WebrtcStageReporter, lowData = false, flags: FeatureFlags = readFeatureFlags()): Promise<WebrtcSession> {
    const existing = [...this.sessions.values()].find((session) => session.hostId === host.id);
    if (existing) {
      const stale = await this.runningStreamerMismatch(host, binary);
      const flagsChanged = streamerFlagArgs(existing.flags ?? readFeatureFlags()) !== streamerFlagArgs(flags);
      if (!stale && !flagsChanged) {
        onStage?.("viewer", { label: "Reusing the live WebRTC session" });
        return existing;
      }
      await this.stop(existing.id);
    }
    onStage?.("connect");
    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const resolved = await this.ssh.connect(host);
      const taskName = `${TASK_PREFIX}${crypto.randomUUID().slice(0, 8)}`;
      try {
        onStage?.("cleanup");
        await execCommand(resolved.conn, powershellCommand(webrtcOrphanCleanupScript()), { timeoutMs: CLEANUP_TIMEOUT_MS });
        const remoteDir = await resolveRemoteWebrtcDir(resolved.conn);
        await execCommand(resolved.conn, powershellCommand(`New-Item -ItemType Directory -Force -Path ${REMOTE_DIR_PS} | Out-Null`), {
          timeoutMs: SETUP_TIMEOUT_MS,
        });
        onStage?.("upload");
        const cached = await remoteCacheMatches(resolved.conn, binary);
        if (cached) {
          onStage?.("upload", { label: "Using cached WebRTC streamer" });
        } else {
          await execCommand(resolved.conn, powershellCommand(webrtcUnlockBinaryScript()), { timeoutMs: SETUP_TIMEOUT_MS });
          const data = await fs.readFile(binary);
          await withSftp(resolved.conn, (sftp) => sftpWriteFile(sftp, `${remoteDir}\\dhd-webrtc.exe`, data));
        }
        onStage?.("service");
        const start = await execCommand(
          resolved.conn,
          powershellCommand(startWebrtcScript(`${remoteDir}\\dhd-webrtc.exe`, taskName, lowData, streamerFlagArgs(flags)), {
            watchdogMs: powershellWatchdogMs(START_TIMEOUT_MS),
          }),
          { timeoutMs: START_TIMEOUT_MS },
        );
        if ((start.code && start.code !== 0) || !start.stdout.includes("WEBRTC_READY")) {
          throw new Error(start.stderr.trim() || start.stdout.trim() || "Failed to start portable WebRTC streamer");
        }
        onStage?.("monitors");
        const session: LiveWebrtcSession = {
          id: crypto.randomUUID(),
          hostId: host.id,
          host,
          taskName,
          monitors: await queryWebrtcMonitors(resolved.conn, { host, ssh: this.ssh }).catch(() => []),
          conn: resolved.conn,
          startedAt: new Date().toISOString(),
          attached: false,
          viewers: 0,
          flags,
        };
        this.sessions.set(session.id, session);
        this.watchConnection(session);
        session.attachTimer = setTimeout(() => {
          if (!session.attached) void this.stop(session.id);
        }, this.attachTimeoutMs);
        session.attachTimer.unref?.();
        return session;
      } catch (err) {
        lastError = err;
        await this.cleanup(host, resolved.conn, taskName);
        resolved.conn.end();
        if (attempt < 2 && isTransientSshError(err)) {
          onStage?.("connect", { label: "Retrying WebRTC start after a dropped SSH command" });
          continue;
        }
        throw err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Failed to start portable WebRTC streamer");
  }

  async recoverConnection(sessionId: string): Promise<WebrtcSession | undefined> {
    const pending = this.recoveries.get(sessionId);
    if (pending) return pending;
    const work = this.recoverConnectionOnce(sessionId).finally(() => {
      this.recoveries.delete(sessionId);
    });
    this.recoveries.set(sessionId, work);
    return work;
  }

  private async recoverConnectionOnce(sessionId: string): Promise<WebrtcSession | undefined> {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    try {
      const resolved = await this.ssh.connect(session.host);
      const previous = session.conn;
      this.unwatchConnection(session.id);
      session.conn = resolved.conn;
      this.watchConnection(session);
      try {
        previous.end();
      } catch {
        // The previous tunnel is already gone.
      }
      webrtcLog(`ssh reconnected session=${session.id} host=${session.hostId}`);
      return session;
    } catch (err) {
      webrtcLog(`ssh reconnect failed session=${session.id}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  private unwatchConnection(sessionId: string): void {
    const watcher = this.watchers.get(sessionId);
    if (!watcher) return;
    watcher.conn.off("close", watcher.onClose);
    watcher.conn.off("error", watcher.onError);
    this.watchers.delete(sessionId);
  }

  private watchConnection(session: LiveWebrtcSession): void {
    this.unwatchConnection(session.id);
    const onClose = () => {
      if (!this.sessions.has(session.id)) return;
      webrtcLog(`ssh closed session=${session.id} host=${session.hostId}`);
      void this.recoverConnection(session.id).then((recovered) => {
        if (!recovered && this.sessions.has(session.id)) void this.stop(session.id);
      });
    };
    const onError = (err: Error) => {
      webrtcLog(`ssh error session=${session.id}: ${err.message}`);
    };
    session.conn.once("close", onClose);
    session.conn.on("error", onError);
    this.watchers.set(session.id, { conn: session.conn, onClose, onError });
  }

  async stop(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    this.unwatchConnection(sessionId);
    this.recoveries.delete(sessionId);
    if (session.attachTimer) clearTimeout(session.attachTimer);
    if (session.idleTimer) clearTimeout(session.idleTimer);
    await this.cleanup(session.host, session.conn, session.taskName);
    session.conn.end();
  }

  async stopHost(hostId: string): Promise<void> {
    for (const session of [...this.sessions.values()]) {
      if (session.hostId === hostId) await this.stop(session.id);
    }
  }

  async stopAll(): Promise<void> {
    for (const session of [...this.sessions.values()]) await this.stop(session.id);
  }

  async clearCache(host: FriendHost): Promise<void> {
    await this.stopHost(host.id);
    await this.ssh.withSsh(host, (conn) => execCommand(conn, powershellCommand(webrtcClearCacheScript()), { timeoutMs: CLEANUP_TIMEOUT_MS, priority: true }), { priority: true });
  }

  private async cleanup(host: FriendHost, conn: Client, taskName: string): Promise<boolean> {
    const script = powershellCommand(webrtcCleanupScript(taskName));
    try {
      await execCommand(conn, script, { timeoutMs: CLEANUP_TIMEOUT_MS });
      return true;
    } catch {
      try {
        await this.ssh.withSsh(host, (fresh) => execCommand(fresh, script, { timeoutMs: CLEANUP_TIMEOUT_MS, priority: true }), { priority: true });
        return true;
      } catch {
        return false;
      }
    }
  }
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function queryStreamerMonitors(conn: Client, timeoutMs = 4000): Promise<MonitorBounds[]> {
  const stream = await withTimeout(openLoopbackForward(conn, WEBRTC_PORT), timeoutMs, "Streamer monitor tunnel timed out");
  try {
    return await new Promise<MonitorBounds[]>((resolve, reject) => {
      const reader = new PacketReader();
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Streamer monitor query timed out"));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        stream.off("data", onData);
        stream.off("error", onError);
        stream.off("close", onClose);
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error("Streamer closed before reporting monitors"));
      };
      const onData = (chunk: Buffer) => {
        try {
          for (const packet of reader.push(chunk)) {
            if (packet.kind !== PacketType.json) continue;
            const msg = JSON.parse(packet.payload.toString("utf8")) as StreamerMessage;
            if ((msg.type === "ready" || msg.type === "control") && Array.isArray(msg.monitors) && msg.monitors.length > 0) {
              cleanup();
              resolve(
                msg.monitors.map((item, index) => ({
                  id: item.id || `monitor-${index + 1}`,
                  name: item.name || `Monitor ${index + 1}`,
                  x: item.x,
                  y: item.y,
                  width: item.width,
                  height: item.height,
                  primary: Boolean(item.primary),
                  adapterVendor: item.adapterVendor,
                  internal: Boolean(item.internal),
                })),
              );
              return;
            }
          }
        } catch (err) {
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };
      stream.on("data", onData);
      stream.on("error", onError);
      stream.on("close", onClose);
      stream.write(encodeJson({ type: "control" }));
    });
  } finally {
    stream.close();
  }
}

export async function queryStreamerControl(
  conn: Client,
  type: "stats" | "processes",
  timeoutMs = 8000,
): Promise<Record<string, unknown>> {
  const stream = await withTimeout(openLoopbackForward(conn, WEBRTC_PORT), timeoutMs, "Streamer control tunnel timed out");
  try {
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const reader = new PacketReader();
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Streamer control query timed out"));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        stream.off("data", onData);
        stream.off("error", onError);
        stream.off("close", onClose);
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error("Streamer closed before reporting stats"));
      };
      const onData = (chunk: Buffer) => {
        try {
          for (const packet of reader.push(chunk)) {
            if (packet.kind !== PacketType.json) continue;
            const msg = JSON.parse(packet.payload.toString("utf8")) as StreamerMessage & { body?: string };
            if (msg.type === type || msg.type === "stats" || msg.type === "processes") {
              cleanup();
              if (msg.body) {
                resolve(JSON.parse(msg.body) as Record<string, unknown>);
                return;
              }
              resolve(msg as unknown as Record<string, unknown>);
              return;
            }
          }
        } catch (err) {
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };
      stream.on("data", onData);
      stream.on("error", onError);
      stream.on("close", onClose);
      stream.write(encodeJson({ type: "control" }));
      stream.write(encodeJson({ type }));
    });
  } finally {
    stream.close();
  }
}

export async function queryWebrtcMonitors(
  conn: Client,
  retry?: { host: FriendHost; ssh: SshGateway },
): Promise<MonitorBounds[]> {
  try {
    const reported = await queryStreamerMonitors(conn);
    if (reported.length > 0) return reported;
  } catch {
    // Fall back to the interactive PowerShell query when the streamer is not reporting yet.
  }
  return queryRemoteMonitors(conn, retry);
}

function psQuote(value: string): string {
  return value.replace(/'/g, "''");
}

export function startWebrtcScript(exe: string, taskName: string, lowData: boolean, extraArgs = streamerFlagArgs()): string {
  return `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$exe = '${psQuote(exe)}'
$task = '${psQuote(taskName)}'
$rule = '${FIREWALL_PREFIX}-' + $task
try {
  New-NetFirewallRule -DisplayName $rule -Group '${FIREWALL_PREFIX}' -Direction Inbound -Program $exe -Action Block -Profile Any -ErrorAction Stop | Out-Null
} catch {
  try { netsh.exe advfirewall firewall add rule ("name=" + $rule) dir=in action=block ("program=" + $exe) enable=yes | Out-Null } catch {}
}
$args = '--listen 127.0.0.1:${WEBRTC_PORT} --monitor all --fps ${lowData ? 12 : 60}${lowData ? " --low-data" : ""}${extraArgs}'
$action = New-ScheduledTaskAction -Execute $exe -Argument $args
$user = $env:USERNAME
if (-not $user) { $user = 'SYSTEM' }
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden -ExecutionTimeLimit (New-TimeSpan -Hours 12)
Register-ScheduledTask -TaskName $task -Action $action -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $task
$deadline = (Get-Date).AddSeconds(25)
$listening = $null
do {
  Start-Sleep -Milliseconds 400
  $netstat = @(netstat -an | Select-String ':${WEBRTC_PORT}\\s+.*LISTENING')
  $listening = $netstat | Where-Object { $_.Line -match '127\\.0\\.0\\.1:${WEBRTC_PORT}|\\[::1\\]:${WEBRTC_PORT}' }
} while (-not $listening -and (Get-Date) -lt $deadline)
if (-not $listening) { throw 'Portable WebRTC streamer did not bind 127.0.0.1:${WEBRTC_PORT}' }
Write-Output 'WEBRTC_READY'
`.trim();
}

export function webrtcCleanupScript(taskName: string | null): string {
  if (!taskName) return webrtcOrphanCleanupScript();
  const filter = psQuote(taskName);
  return `
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$remoteDir = ${REMOTE_DIR_PS}
Get-ScheduledTask -TaskName '${filter}' -ErrorAction SilentlyContinue | ForEach-Object {
  Stop-ScheduledTask -TaskName $_.TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $_.TaskName -Confirm:$false -ErrorAction SilentlyContinue
}
$others = @(Get-ScheduledTask -TaskName '${TASK_PREFIX}*' -ErrorAction SilentlyContinue | Where-Object { $_.State -eq 'Running' -and $_.TaskName -ne '${filter}' })
if ($others.Count -eq 0) {
  Get-CimInstance -ClassName Win32_Process -OperationTimeoutSec 5 -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($remoteDir, [StringComparison]::OrdinalIgnoreCase) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
Get-NetFirewallRule -DisplayName '${FIREWALL_PREFIX}-${filter}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
netsh.exe advfirewall firewall delete rule name="${FIREWALL_PREFIX}-${filter}" 2>$null | Out-Null
Write-Output 'WEBRTC_CLEANUP_OK'
`.trim();
}

export function webrtcOrphanCleanupScript(): string {
  return `
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$remoteDir = ${REMOTE_DIR_PS}
Get-ScheduledTask -TaskName '${TASK_PREFIX}*' -ErrorAction SilentlyContinue | ForEach-Object {
  Stop-ScheduledTask -TaskName $_.TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $_.TaskName -Confirm:$false -ErrorAction SilentlyContinue
}
Get-CimInstance -ClassName Win32_Process -OperationTimeoutSec 5 -ErrorAction SilentlyContinue |
  Where-Object {
    ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($remoteDir, [StringComparison]::OrdinalIgnoreCase)) -or
    ($_.Name -and $_.Name.Equals('dhd-webrtc.exe', [StringComparison]::OrdinalIgnoreCase))
  } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-Process -Name 'dhd-webrtc' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Get-NetFirewallRule -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -like '${FIREWALL_PREFIX}-*' } |
  ForEach-Object {
    $ruleName = $_.DisplayName
    Remove-NetFirewallRule -Name $_.Name -ErrorAction SilentlyContinue
    netsh.exe advfirewall firewall delete rule name="$ruleName" 2>$null | Out-Null
  }
Write-Output 'WEBRTC_CLEANUP_OK'
`.trim();
}

export function webrtcUnlockBinaryScript(): string {
  return `
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$exe = Join-Path ${REMOTE_DIR_PS} 'dhd-webrtc.exe'
Get-CimInstance -ClassName Win32_Process -OperationTimeoutSec 5 -ErrorAction SilentlyContinue |
  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.Equals($exe, [StringComparison]::OrdinalIgnoreCase) } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 200
Write-Output 'WEBRTC_UNLOCK_OK'
`.trim();
}

export function webrtcClearCacheScript(): string {
  return `
$ErrorActionPreference = 'Continue'
$remoteDir = ${REMOTE_DIR_PS}
if (Test-Path $remoteDir) { Remove-Item -Recurse -Force $remoteDir -ErrorAction SilentlyContinue }
if (Test-Path $remoteDir) { Write-Output 'WEBRTC_CACHE_LEFTOVER' } else { Write-Output 'WEBRTC_CACHE_CLEARED' }
`.trim();
}

async function resolveRemoteWebrtcDir(conn: Client): Promise<string> {
  const result = await execCommand(conn, powershellCommand(`Write-Output ${REMOTE_DIR_PS}`), { timeoutMs: SETUP_TIMEOUT_MS });
  const dir = result.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
  if (!dir) throw new Error("Unable to resolve %TEMP%\\DarkHelpDesk-WebRTC on the selected PC");
  return dir.replace(/\//g, "\\");
}

async function remoteCacheMatches(conn: Client, localBinary: string): Promise<boolean> {
  const data = await fs.readFile(localBinary);
  const sha256 = createHash("sha256").update(data).digest("hex");
  const script = `
$ErrorActionPreference = 'Continue'
$p = Join-Path ${REMOTE_DIR_PS} 'dhd-webrtc.exe'
if (-not (Test-Path -LiteralPath $p)) { Write-Output 'CACHE_MISS'; exit 0 }
$item = Get-Item -LiteralPath $p
if ([int64]$item.Length -ne ${data.length}) { Write-Output 'CACHE_MISS'; exit 0 }
$hash = (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant()
if ($hash -ne '${sha256}') { Write-Output 'CACHE_MISS'; exit 0 }
Write-Output 'CACHE_HIT'
`.trim();
  const result = await execCommand(conn, powershellCommand(script), { timeoutMs: SETUP_TIMEOUT_MS });
  return result.stdout.includes("CACHE_HIT") && !result.stdout.includes("CACHE_MISS");
}

export { REMOTE_DIR_NAME, TASK_PREFIX, FIREWALL_PREFIX, WEBRTC_PORT };
