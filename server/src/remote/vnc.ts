import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { Client } from "ssh2";
import type { FriendHost } from "../types.js";
import { execCommand, isTransientSshError, powershellCommand, powershellWatchdogMs, SshGateway } from "../ssh/client.js";
import {
  interactiveMonitorScript,
  isVirtualSession0Monitor,
  MONITOR_QUERY_SCRIPT,
  monitorCleanupScript,
  monitorWorkDir,
  parseMonitorBounds,
  type MonitorBounds,
} from "./monitors.js";
import { createHostPromiseGate } from "./hostGate.js";
import { withSftp, sftpWriteFile } from "./sftp.js";
import { encodeUltraVncIniPassword, encodeVncPassword, randomVncPassword } from "./vnc-password.js";

const REMOTE_DIR_NAME = "DarkHelpDesk-VNC";
const REMOTE_DIR_PS = `(Join-Path ([IO.Path]::GetTempPath()) '${REMOTE_DIR_NAME}')`;
const VNC_PORT = 5900;
const SERVICE_PREFIX = "DHDVNC";
const FIREWALL_PREFIX = "DarkHelpDesk-VNC";
const START_TIMEOUT_MS = 90_000;
const CLEANUP_TIMEOUT_MS = 60_000;
const SETUP_TIMEOUT_MS = 45_000;
const CACHE_TIMEOUT_MS = 60_000;
const MONITOR_TIMEOUT_MS = 45_000;
const DEFAULT_ATTACH_TIMEOUT_MS = 90_000;
const START_ATTEMPTS = 2;

export interface VncToolsStatus {
  ready: boolean;
  dir: string;
  binary: string | null;
  kind: "tight" | "ultra" | null;
  hint: string;
}

export interface VncSession {
  id: string;
  hostId: string;
  password: string;
  serviceName: string;
  monitors: MonitorBounds[];
  conn: Client;
  startedAt: string;
}

interface LiveVncSession extends VncSession {
  host: FriendHost;
  attached: boolean;
  attachTimer?: NodeJS.Timeout;
}

export interface VncManagerOptions {
  /** Stop a started session if no browser attaches to it within this window. */
  attachTimeoutMs?: number;
}

export async function inspectVncTools(dir: string): Promise<VncToolsStatus> {
  const candidates: Array<{ file: string; kind: "tight" | "ultra" }> = [
    { file: "tvnserver.exe", kind: "tight" },
    { file: "winvnc.exe", kind: "ultra" },
    { file: "WinVNC.exe", kind: "ultra" },
  ];
  for (const candidate of candidates) {
    const full = path.join(dir, candidate.file);
    try {
      await fs.access(full);
      return {
        ready: true,
        dir,
        binary: full,
        kind: candidate.kind,
        hint: `Using ${candidate.file} from ${dir}`,
      };
    } catch {
      // Keep looking.
    }
  }
  return {
    ready: false,
    dir,
    binary: null,
    kind: null,
    hint: `Drop a portable TightVNC tvnserver.exe or UltraVNC winvnc.exe into ${dir} on Lab. See tools/vnc/README.md.`,
  };
}

export async function listVncToolFiles(dir: string): Promise<string[]> {
  try {
    const names = await fs.readdir(dir);
    return names
      .filter((name) => name.toLowerCase() !== "readme.md")
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

export function monitorOrphanSweepScript(): string {
  return `
$ErrorActionPreference = 'Continue'
Get-ScheduledTask -TaskName 'DarkHelpDesk-Mon-*' -ErrorAction SilentlyContinue | ForEach-Object {
  Stop-ScheduledTask -TaskName $_.TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $_.TaskName -Confirm:$false -ErrorAction SilentlyContinue
}
`.trim();
}

const monitorQueryGate = createHostPromiseGate<MonitorBounds[]>();

async function queryRemoteMonitorsOnce(
  conn: Client,
  retry?: { host: FriendHost; ssh: SshGateway },
): Promise<MonitorBounds[]> {
  const taskName = `DarkHelpDesk-Mon-${crypto.randomUUID().slice(0, 8)}`;
  const workDir = monitorWorkDir(taskName);
  const cleanup = powershellCommand(monitorCleanupScript(taskName, workDir));
  let cleaned = false;
  try {
    const interactive = await execCommand(conn, powershellCommand(interactiveMonitorScript(taskName, workDir)), { timeoutMs: MONITOR_TIMEOUT_MS });
    if (!interactive.code) {
      const parsed = parseMonitorBounds(interactive.stdout);
      if (parsed.length > 0 && !isVirtualSession0Monitor(parsed)) return parsed;
    }
  } catch {
    // Fall back to the SSH session query.
  } finally {
    try {
      await execCommand(conn, cleanup, { timeoutMs: MONITOR_TIMEOUT_MS });
      cleaned = true;
    } catch {
      cleaned = false;
    }
    if (!cleaned && retry) {
      await retry.ssh
        .withSsh(retry.host, (fresh) => execCommand(fresh, cleanup, { timeoutMs: MONITOR_TIMEOUT_MS, priority: true }), { priority: true })
        .catch(() => undefined);
    }
  }
  const fallback = await execCommand(conn, powershellCommand(MONITOR_QUERY_SCRIPT), { timeoutMs: MONITOR_TIMEOUT_MS });
  const parsed = parseMonitorBounds(fallback.stdout);
  if (isVirtualSession0Monitor(parsed)) return [];
  return parsed;
}

export async function queryRemoteMonitors(
  conn: Client,
  retry?: { host: FriendHost; ssh: SshGateway },
): Promise<MonitorBounds[]> {
  const hostId = retry?.host.id;
  if (!hostId) return queryRemoteMonitorsOnce(conn, retry);
  return monitorQueryGate.run(hostId, () => queryRemoteMonitorsOnce(conn, retry));
}

export type VncStageReporter = (
  stage: "tools" | "connect" | "cleanup" | "upload" | "service" | "monitors" | "tunnel" | "viewer",
  extra?: { label?: string },
) => void;

export class VncSessionManager {
  private readonly sessions = new Map<string, LiveVncSession>();
  private readonly attachTimeoutMs: number;

  constructor(
    private readonly ssh: SshGateway,
    private readonly toolsDir: string,
    options: VncManagerOptions = {},
  ) {
    this.attachTimeoutMs = options.attachTimeoutMs ?? DEFAULT_ATTACH_TIMEOUT_MS;
  }

  get(id: string): VncSession | undefined {
    return this.sessions.get(id);
  }

  list(): VncSession[] {
    return [...this.sessions.values()];
  }

  /** Called by the WebSocket bridge once a browser is streaming from the session. */
  markAttached(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.attached = true;
    if (session.attachTimer) clearTimeout(session.attachTimer);
    session.attachTimer = undefined;
  }

  async start(host: FriendHost, onStage?: VncStageReporter): Promise<VncSession> {
    onStage?.("tools");
    const tools = await inspectVncTools(this.toolsDir);
    if (!tools.ready || !tools.binary || !tools.kind) {
      throw Object.assign(new Error(tools.hint), { status: 409, tools });
    }
    const existing = [...this.sessions.values()].find((session) => session.hostId === host.id);
    if (existing) {
      onStage?.("viewer", { label: "Reusing the live VNC session" });
      return existing;
    }

    onStage?.("connect");
    let lastError: unknown;
    for (let attempt = 1; attempt <= START_ATTEMPTS; attempt += 1) {
      // Dedicated non-pooled SSH: VNC upload + service start + later tunnel traffic
      // must not share the short-lived pool connection used by Files/Processes.
      const resolved = await this.ssh.connect(host);
      const password = randomVncPassword();
      const serviceName = `${SERVICE_PREFIX}${crypto.randomUUID().slice(0, 8)}`;
      try {
        onStage?.("cleanup");
        await execCommand(resolved.conn, powershellCommand(vncCleanupScript(null)), { timeoutMs: CLEANUP_TIMEOUT_MS });
        const remoteDir = await resolveRemoteVncDir(resolved.conn);
        await execCommand(resolved.conn, powershellCommand(`New-Item -ItemType Directory -Force -Path ${REMOTE_DIR_PS} | Out-Null`), {
          timeoutMs: SETUP_TIMEOUT_MS,
        });
        onStage?.("upload");
        const files = await listVncToolFiles(this.toolsDir);
        const cached = await remoteCacheMatches(resolved.conn, files);
        if (cached) {
          onStage?.("upload", { label: "Using cached VNC binaries" });
        } else {
          onStage?.("upload");
          await withSftp(resolved.conn, async (sftp) => {
            for (const file of files) {
              const data = await fs.readFile(file);
              await sftpWriteFile(sftp, `${remoteDir}\\${path.basename(file)}`, data);
            }
          });
        }
        onStage?.("service");
        const remoteExe = `${remoteDir}\\${path.basename(tools.binary)}`;
        const start = await execCommand(
          resolved.conn,
          powershellCommand(startVncScript(tools.kind, remoteExe, serviceName, password), {
            watchdogMs: powershellWatchdogMs(START_TIMEOUT_MS),
          }),
          { timeoutMs: START_TIMEOUT_MS },
        );
        if ((start.code && start.code !== 0) || !start.stdout.includes("VNC_READY")) {
          throw new Error(start.stderr.trim() || start.stdout.trim() || "Failed to start temporary VNC service");
        }
        onStage?.("monitors");
        const session: LiveVncSession = {
          id: crypto.randomUUID(),
          hostId: host.id,
          host,
          password,
          serviceName,
          monitors: await queryRemoteMonitors(resolved.conn, { host, ssh: this.ssh }).catch(() => []),
          conn: resolved.conn,
          startedAt: new Date().toISOString(),
          attached: false,
        };
        this.sessions.set(session.id, session);
        resolved.conn.once("close", () => {
          if (this.sessions.has(session.id)) void this.stop(session.id);
        });
        session.attachTimer = setTimeout(() => {
          if (!session.attached) void this.stop(session.id);
        }, this.attachTimeoutMs);
        session.attachTimer.unref?.();
        return session;
      } catch (err) {
        lastError = err;
        await this.cleanup(host, resolved.conn, serviceName);
        resolved.conn.end();
        if (attempt < START_ATTEMPTS && isTransientSshError(err)) {
          onStage?.("connect", { label: "Retrying VNC start after a dropped SSH command" });
          continue;
        }
        throw err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Failed to start temporary VNC service");
  }

  async stop(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    if (session.attachTimer) clearTimeout(session.attachTimer);
    await this.cleanup(session.host, session.conn, session.serviceName);
    session.conn.end();
  }

  async stopHost(hostId: string): Promise<void> {
    for (const session of [...this.sessions.values()]) {
      if (session.hostId === hostId) await this.stop(session.id);
    }
  }

  async stopAll(): Promise<void> {
    for (const session of [...this.sessions.values()]) {
      await this.stop(session.id);
    }
  }

  async clearCache(host: FriendHost): Promise<void> {
    await this.stopHost(host.id);
    await this.ssh.withSsh(host, (conn) => execCommand(conn, powershellCommand(vncClearCacheScript()), { timeoutMs: CLEANUP_TIMEOUT_MS, priority: true }), { priority: true });
  }

  /**
   * Runs cleanup on the session's own SSH connection, and if that connection is
   * already gone (disconnect, timeout, network drop) opens a fresh one through
   * the gateway so the SYSTEM service, firewall rule and temp folder never linger.
   */
  private async cleanup(host: FriendHost, conn: Client, serviceName: string): Promise<boolean> {
    const script = powershellCommand(vncCleanupScript(serviceName));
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

function psQuote(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * TightVNC service-mode settings (HKLM\SOFTWARE\TightVNC\Server).
 * TightVNC 2.x has no documented ShareRect / single-monitor capture option, and
 * the bundled tools/vnc binaries must stay unchanged. The RFB server therefore
 * always encodes the full virtual desktop; the browser crops to one monitor.
 */

/** Reports whether the active VNC server can clip to one monitor without replacing tools/vnc. */
export function vncSupportsSingleMonitorClip(_kind: "tight" | "ultra" | null): boolean {
  // Neither bundled TightVNC nor the UltraVNC start path exposes a documented
  // single-monitor clip without replacing tools/vnc, which this change leaves intact.
  return false;
}

export function tightVncRegistryValues(passwordHex: string): Array<{ name: string; type: "DWord" | "Binary"; value: number | string }> {
  return [
    { name: "AcceptRfbConnections", type: "DWord", value: 1 },
    { name: "RfbPort", type: "DWord", value: VNC_PORT },
    { name: "LoopbackOnly", type: "DWord", value: 1 },
    { name: "AllowLoopback", type: "DWord", value: 1 },
    { name: "AcceptHttpConnections", type: "DWord", value: 0 },
    { name: "UseVncAuthentication", type: "DWord", value: 1 },
    { name: "Password", type: "Binary", value: passwordHex },
    { name: "PasswordViewOnly", type: "Binary", value: passwordHex },
    { name: "UseControlAuthentication", type: "DWord", value: 0 },
    { name: "RunControlInterface", type: "DWord", value: 0 },
    { name: "EnableFileTransfers", type: "DWord", value: 0 },
    { name: "RemoveWallpaper", type: "DWord", value: 0 },
    { name: "AlwaysShared", type: "DWord", value: 1 },
    { name: "NeverShared", type: "DWord", value: 0 },
    { name: "DisconnectClients", type: "DWord", value: 0 },
    { name: "BlockRemoteInput", type: "DWord", value: 0 },
    { name: "BlockLocalInput", type: "DWord", value: 0 },
    { name: "LogLevel", type: "DWord", value: 0 },
  ];
}

/** UltraVNC ultravnc.ini, written next to winvnc.exe where service mode reads it. */
export function ultraVncIni(password: string): string {
  const passwd = encodeUltraVncIniPassword(password);
  return [
    "[ultravnc]",
    `passwd=${passwd}`,
    `passwd2=${passwd}`,
    "[admin]",
    "UseRegistry=0",
    "MSLogonRequired=0",
    "NewMSLogon=0",
    "AuthRequired=1",
    "DisableTrayIcon=1",
    "LoopbackOnly=1",
    "AllowLoopback=1",
    `PortNumber=${VNC_PORT}`,
    "AutoPortSelect=0",
    "SocketConnect=1",
    "HTTPConnect=0",
    "XDMCPConnect=0",
    "AllowShutdown=0",
    "AllowProperties=0",
    "AllowEditClients=0",
    "AllowInjection=0",
    "FileTransferEnabled=0",
    "BlankMonitorEnabled=0",
    "InputsEnabled=1",
    "LockSetting=0",
    "RemoveWallpaper=0",
    "QuerySetting=2",
    "QueryIfNoLogon=0",
    "QueryAccept=0",
    "IdleTimeout=0",
    "DebugMode=0",
    "Avilog=0",
    "rdpmode=0",
    "kickrdp=0",
    "cloudEnabled=0",
    "service_commandline=",
    "accept_reject_mesg=",
    "",
  ].join("\r\n");
}

/**
 * Pre-seeds every config value (registry for TightVNC, ultravnc.ini for UltraVNC),
 * blocks the binary at the firewall, and only then creates and starts the
 * temporary SYSTEM service, so the server never shows a first-run wizard,
 * password prompt, tray icon, or Windows Defender Firewall alert.
 */
export function startVncScript(kind: "tight" | "ultra", exe: string, serviceName: string, password: string): string {
  const encoded = encodeVncPassword(password);
  const tightValues = tightVncRegistryValues(encoded)
    .map((entry) =>
      entry.type === "Binary"
        ? `  Set-ItemProperty -Path $key -Name '${entry.name}' -Value (Convert-HexToBytes '${entry.value}') -Type Binary`
        : `  Set-ItemProperty -Path $key -Name '${entry.name}' -Value ${entry.value} -Type DWord`,
    )
    .join("\n");
  return `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$exe = '${psQuote(exe)}'
$svc = '${psQuote(serviceName)}'
$remoteDir = ${REMOTE_DIR_PS}
function Convert-HexToBytes([string]$Value) {
  $bytes = New-Object byte[] ($Value.Length / 2)
  for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($Value.Substring($i * 2, 2), 16) }
  return $bytes
}
$busy = Get-NetTCPConnection -LocalPort ${VNC_PORT} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($busy) {
  $owner = (Get-Process -Id $busy.OwningProcess -ErrorAction SilentlyContinue).Path
  throw "Port ${VNC_PORT} is already in use on this PC ($owner). Stop the existing VNC server first."
}
if ('${kind}' -eq 'tight') {
  $targets = @(
    @{ Key = 'HKLM:\\SOFTWARE\\TightVNC\\Server'; Root = 'HKLM\\SOFTWARE\\TightVNC'; RootPs = 'HKLM:\\SOFTWARE\\TightVNC'; Tag = 'hklm' },
    @{ Key = 'Registry::HKEY_USERS\\S-1-5-18\\Software\\TightVNC\\Server'; Root = 'HKU\\S-1-5-18\\Software\\TightVNC'; RootPs = 'Registry::HKEY_USERS\\S-1-5-18\\Software\\TightVNC'; Tag = 'system' }
  )
  foreach ($t in $targets) {
    if (Test-Path $t.RootPs) {
      reg.exe export $t.Root (Join-Path $remoteDir ('tightvnc-backup-' + $t.Tag + '.reg')) /y | Out-Null
    } else {
      Set-Content -Path (Join-Path $remoteDir ('tightvnc-created-' + $t.Tag + '.txt')) -Value $t.RootPs -Encoding ASCII
    }
    $key = $t.Key
    New-Item -Path $key -Force | Out-Null
${tightValues}
  }
  $bin = '"' + $exe + '" -service'
  $fallbackArgs = '-run'
} else {
  $ini = Join-Path (Split-Path -Parent $exe) 'ultravnc.ini'
  @'
${ultraVncIni(password)}
'@ | Set-Content -Path $ini -Encoding ASCII
  $bin = '"' + $exe + '" -service'
  $fallbackArgs = '-run'
}
$rule = '${FIREWALL_PREFIX}-' + $svc
try {
  New-NetFirewallRule -DisplayName $rule -Group '${FIREWALL_PREFIX}' -Direction Inbound -Program $exe -Action Block -Profile Any -ErrorAction Stop | Out-Null
} catch {
  try { netsh.exe advfirewall firewall add rule ("name=" + $rule) dir=in action=block ("program=" + $exe) enable=yes | Out-Null } catch {}
}
try {
  New-Service -Name $svc -BinaryPathName $bin -DisplayName ('DarkHelpDesk temporary VNC ' + $svc) -StartupType Manual -ErrorAction Stop | Out-Null
} catch {
  throw ('Unable to create temporary VNC service. The SSH account must be an administrator. ' + $_.Exception.Message)
}
$serviceStarted = $true
try { Start-Service -Name $svc -ErrorAction Stop } catch { $serviceStarted = $false }
if (-not $serviceStarted) {
  $action = New-ScheduledTaskAction -Execute $exe -Argument $fallbackArgs
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden -ExecutionTimeLimit (New-TimeSpan -Hours 12)
  Register-ScheduledTask -TaskName $svc -Action $action -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName $svc
}
$deadline = (Get-Date).AddSeconds(30)
$listening = $null
$exposed = $null
do {
  Start-Sleep -Milliseconds 400
  # Prefer netstat: Get-NetTCPConnection can hang on some Windows builds and
  # previously burned the 20 s SSH command timeout on same-LAN PCs.
  $netstat = @(netstat -an | Select-String ':${VNC_PORT}\\s+.*LISTENING')
  $listening = $netstat | Where-Object { $_.Line -match '127\\.0\\.0\\.1:${VNC_PORT}|\\[::1\\]:${VNC_PORT}|\\[::ffff:127\\.0\\.0\\.1\\]:${VNC_PORT}' }
  $exposed = $netstat | Where-Object { $_.Line -notmatch '127\\.0\\.0\\.1:${VNC_PORT}|\\[::1\\]:${VNC_PORT}|\\[::ffff:127\\.0\\.0\\.1\\]:${VNC_PORT}' }
  if (-not $listening -and -not $exposed) {
    $listeners = @(Get-NetTCPConnection -LocalPort ${VNC_PORT} -State Listen -ErrorAction SilentlyContinue)
    $listening = $listeners | Where-Object { $_.LocalAddress -in @('127.0.0.1', '::1', '::ffff:127.0.0.1') }
    $exposed = $listeners | Where-Object { $_.LocalAddress -notin @('127.0.0.1', '::1', '::ffff:127.0.0.1') }
  }
} while (-not $listening -and -not $exposed -and (Get-Date) -lt $deadline)
if ($exposed) { throw 'Temporary VNC server bound a non-loopback address; refusing to expose it. Cleaning up.' }
if (-not $listening) { throw 'Temporary VNC service did not bind 127.0.0.1:${VNC_PORT}' }
Write-Output 'VNC_READY'
`.trim();
}

/**
 * Stops and deletes the temporary service/task, kills anything still running
 * from the temp folder, removes the firewall rule, restores or removes the
 * TightVNC registry keys, and leaves the cached binaries in %TEMP%\DarkHelpDesk-VNC.
 * With a null service name it sweeps every DarkHelpDesk VNC leftover on the PC.
 */
export function vncCleanupScript(serviceName: string | null): string {
  const svcFilter = serviceName ? `Name='${psQuote(serviceName)}'` : `Name LIKE '${SERVICE_PREFIX}%'`;
  return `
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$remoteDir = ${REMOTE_DIR_PS}
$names = @(Get-CimInstance -ClassName Win32_Service -Filter "${svcFilter}" -OperationTimeoutSec 5 -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name)
${serviceName ? `if ($names -notcontains '${psQuote(serviceName)}') { $names += '${psQuote(serviceName)}' }` : ""}
foreach ($n in $names) { sc.exe stop $n 2>$null | Out-Null }
$stopDeadline = (Get-Date).AddSeconds(6)
while ((Get-Date) -lt $stopDeadline) {
  $running = @(Get-CimInstance -ClassName Win32_Service -Filter "${svcFilter}" -OperationTimeoutSec 5 -ErrorAction SilentlyContinue | Where-Object { $_.State -ne 'Stopped' })
  if ($running.Count -eq 0) { break }
  Start-Sleep -Milliseconds 300
}
foreach ($n in $names) { sc.exe delete $n 2>$null | Out-Null }
Get-ScheduledTask -TaskName '${serviceName ? psQuote(serviceName) : `${SERVICE_PREFIX}*`}' -ErrorAction SilentlyContinue | ForEach-Object {
  Stop-ScheduledTask -TaskName $_.TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $_.TaskName -Confirm:$false -ErrorAction SilentlyContinue
}
Get-CimInstance -ClassName Win32_Process -OperationTimeoutSec 5 -ErrorAction SilentlyContinue |
  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($remoteDir, [StringComparison]::OrdinalIgnoreCase) } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-NetFirewallRule -DisplayName '${FIREWALL_PREFIX}-${serviceName ? psQuote(serviceName) : "*"}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
${serviceName ? `netsh.exe advfirewall firewall delete rule name="${FIREWALL_PREFIX}-${psQuote(serviceName)}" 2>$null | Out-Null` : ""}
$targets = @(
  @{ Root = 'HKLM\\SOFTWARE\\TightVNC'; RootPs = 'HKLM:\\SOFTWARE\\TightVNC'; Tag = 'hklm' },
  @{ Root = 'HKU\\S-1-5-18\\Software\\TightVNC'; RootPs = 'Registry::HKEY_USERS\\S-1-5-18\\Software\\TightVNC'; Tag = 'system' }
)
foreach ($t in $targets) {
  $backup = Join-Path $remoteDir ('tightvnc-backup-' + $t.Tag + '.reg')
  $createdMarker = Join-Path $remoteDir ('tightvnc-created-' + $t.Tag + '.txt')
  if (Test-Path $backup) {
    Remove-Item -Path $t.RootPs -Recurse -Force -ErrorAction SilentlyContinue
    reg.exe import $backup 2>$null | Out-Null
  } elseif (Test-Path $createdMarker) {
    Remove-Item -Path $t.RootPs -Recurse -Force -ErrorAction SilentlyContinue
  }
}
Get-ChildItem -Path $remoteDir -Force -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -like 'tightvnc-backup-*' -or $_.Name -like 'tightvnc-created-*' -or $_.Name -eq 'ultravnc.ini' } |
  Remove-Item -Force -ErrorAction SilentlyContinue
$left = @()
if (Get-CimInstance -ClassName Win32_Service -Filter "${svcFilter}" -OperationTimeoutSec 5 -ErrorAction SilentlyContinue | Where-Object { $_.State -ne 'Stopped' }) { $left += 'service' }
if ($left.Count -gt 0) { Write-Output ('VNC_CLEANUP_LEFTOVER=' + ($left -join ',')) } else { Write-Output 'VNC_CLEANUP_OK' }
`.trim();
}

export function vncClearCacheScript(): string {
  return `
$ErrorActionPreference = 'Continue'
$remoteDir = ${REMOTE_DIR_PS}
if (Test-Path $remoteDir) { Remove-Item -Recurse -Force $remoteDir -ErrorAction SilentlyContinue }
if (Test-Path $remoteDir) { Write-Output 'VNC_CACHE_LEFTOVER' } else { Write-Output 'VNC_CACHE_CLEARED' }
`.trim();
}

export async function resolveRemoteVncDir(conn: Client): Promise<string> {
  const result = await execCommand(conn, powershellCommand(`Write-Output ${REMOTE_DIR_PS}`), { timeoutMs: SETUP_TIMEOUT_MS });
  const dir = result.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
  if (!dir) throw new Error("Unable to resolve %TEMP%\\DarkHelpDesk-VNC on the selected PC");
  return dir.replace(/\//g, "\\");
}

export async function localVncManifest(files: string[]): Promise<Array<{ name: string; size: number; sha256: string }>> {
  const rows = [];
  for (const file of files) {
    const data = await fs.readFile(file);
    rows.push({
      name: path.basename(file),
      size: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
    });
  }
  return rows;
}

export function vncCacheCheckScript(manifest: Array<{ name: string; size: number; sha256: string }>): string {
  const checks = manifest
    .map(
      (item) => `
$p = Join-Path $remoteDir '${item.name.replace(/'/g, "''")}'
if (-not (Test-Path -LiteralPath $p)) { Write-Output 'CACHE_MISS'; exit 0 }
$item = Get-Item -LiteralPath $p
if ([int64]$item.Length -ne ${item.size}) { Write-Output 'CACHE_MISS'; exit 0 }
$hash = (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant()
if ($hash -ne '${item.sha256}') { Write-Output 'CACHE_MISS'; exit 0 }
`,
    )
    .join("\n");
  return `
$ErrorActionPreference = 'Continue'
$remoteDir = ${REMOTE_DIR_PS}
${checks}
Write-Output 'CACHE_HIT'
`.trim();
}

async function remoteCacheMatches(conn: Client, files: string[]): Promise<boolean> {
  if (files.length === 0) return false;
  const manifest = await localVncManifest(files);
  const result = await execCommand(conn, powershellCommand(vncCacheCheckScript(manifest)), { timeoutMs: CACHE_TIMEOUT_MS });
  return result.stdout.includes("CACHE_HIT") && !result.stdout.includes("CACHE_MISS");
}

export { VNC_PORT, REMOTE_DIR_NAME, SERVICE_PREFIX, FIREWALL_PREFIX };
