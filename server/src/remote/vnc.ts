import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Client } from "ssh2";
import type { FriendHost } from "../types.js";
import { execCommand, powershellEncoded, SshGateway } from "../ssh/client.js";
import {
  interactiveMonitorScript,
  MONITOR_QUERY_SCRIPT,
  monitorCleanupScript,
  parseMonitorBounds,
  type MonitorBounds,
} from "./monitors.js";
import { withSftp, sftpWriteFile } from "./sftp.js";
import { encodeVncPassword, randomVncPassword } from "./vnc-password.js";

const REMOTE_DIR = "C:\\Windows\\Temp\\dt-vnc";
const VNC_PORT = 5900;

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

export async function queryRemoteMonitors(conn: Client): Promise<MonitorBounds[]> {
  const taskName = `DarkHelpDesk-Mon-${crypto.randomUUID().slice(0, 8)}`;
  try {
    const interactive = await execCommand(conn, powershellEncoded(interactiveMonitorScript(taskName)));
    if (!interactive.code) {
      const parsed = parseMonitorBounds(interactive.stdout);
      if (parsed.length > 0) return parsed;
    }
  } catch {
    // Fall back to the SSH session query.
  } finally {
    await execCommand(conn, powershellEncoded(monitorCleanupScript(taskName))).catch(() => undefined);
  }
  const fallback = await execCommand(conn, powershellEncoded(MONITOR_QUERY_SCRIPT));
  return parseMonitorBounds(fallback.stdout);
}

export class VncSessionManager {
  private readonly sessions = new Map<string, VncSession>();

  constructor(
    private readonly ssh: SshGateway,
    private readonly toolsDir: string,
  ) {}

  get(id: string): VncSession | undefined {
    return this.sessions.get(id);
  }

  list(): VncSession[] {
    return [...this.sessions.values()];
  }

  async start(host: FriendHost): Promise<VncSession> {
    const tools = await inspectVncTools(this.toolsDir);
    if (!tools.ready || !tools.binary || !tools.kind) {
      throw Object.assign(new Error(tools.hint), { status: 409, tools });
    }
    await this.stopHost(host.id);

    const resolved = await this.ssh.connect(host);
    const password = randomVncPassword();
    const serviceName = `DHDVNC${crypto.randomUUID().slice(0, 8)}`;
    try {
      await execCommand(resolved.conn, powershellEncoded(`New-Item -ItemType Directory -Force -Path '${REMOTE_DIR}' | Out-Null`));
      const files = await listVncToolFiles(this.toolsDir);
      await withSftp(resolved.conn, async (sftp) => {
        for (const file of files) {
          const data = await fs.readFile(file);
          await sftpWriteFile(sftp, `${REMOTE_DIR}\\${path.basename(file)}`, data);
        }
      });
      const remoteExe = `${REMOTE_DIR}\\${path.basename(tools.binary)}`;
      const start = await execCommand(resolved.conn, powershellEncoded(startVncScript(tools.kind, remoteExe, serviceName, password)));
      if (start.code && start.code !== 0) {
        throw new Error(start.stderr.trim() || start.stdout.trim() || "Failed to start temporary VNC service");
      }
      const session: VncSession = {
        id: crypto.randomUUID(),
        hostId: host.id,
        password,
        serviceName,
        monitors: await queryRemoteMonitors(resolved.conn),
        conn: resolved.conn,
        startedAt: new Date().toISOString(),
      };
      this.sessions.set(session.id, session);
      return session;
    } catch (err) {
      await cleanupRemote(resolved.conn, serviceName).catch(() => undefined);
      resolved.conn.end();
      throw err;
    }
  }

  async stop(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    await cleanupRemote(session.conn, session.serviceName).catch(() => undefined);
    session.conn.end();
  }

  async stopHost(hostId: string): Promise<void> {
    for (const session of this.sessions.values()) {
      if (session.hostId === hostId) await this.stop(session.id);
    }
  }

  async stopAll(): Promise<void> {
    for (const session of [...this.sessions.values()]) {
      await this.stop(session.id);
    }
  }
}

function psQuote(value: string): string {
  return value.replace(/'/g, "''");
}

function startVncScript(kind: "tight" | "ultra", exe: string, serviceName: string, password: string): string {
  const encoded = encodeVncPassword(password);
  return `
$ErrorActionPreference = 'Stop'
$exe = '${psQuote(exe)}'
$svc = '${psQuote(serviceName)}'
$hex = '${encoded}'
$remoteDir = '${REMOTE_DIR}'
  $regPath = 'HKLM:\\SOFTWARE\\TightVNC\\Server'
$backupPath = Join-Path $remoteDir 'tightvnc-backup.reg'
function Convert-HexToBytes([string]$Value) {
  $bytes = New-Object byte[] ($Value.Length / 2)
  for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($Value.Substring($i * 2, 2), 16) }
  return $bytes
}
if ('${kind}' -eq 'tight') {
  if (Test-Path $regPath) {
    reg.exe export 'HKLM\\SOFTWARE\\TightVNC' $backupPath /y | Out-Null
  }
  New-Item -Path $regPath -Force | Out-Null
  Set-ItemProperty -Path $regPath -Name 'AcceptRfbConnections' -Value 1 -Type DWord
  Set-ItemProperty -Path $regPath -Name 'AllowLoopback' -Value 1 -Type DWord
  Set-ItemProperty -Path $regPath -Name 'LoopbackOnly' -Value 1 -Type DWord
  Set-ItemProperty -Path $regPath -Name 'AcceptHttpConnections' -Value 0 -Type DWord
  Set-ItemProperty -Path $regPath -Name 'RfbPort' -Value ${VNC_PORT} -Type DWord
  Set-ItemProperty -Path $regPath -Name 'UseVncAuthentication' -Value 1 -Type DWord
  Set-ItemProperty -Path $regPath -Name 'Password' -Value (Convert-HexToBytes $hex) -Type Binary
  $bin = '"' + $exe + '"'
} else {
  $ini = Join-Path $remoteDir 'ultravnc.ini'
  @"
[ultravnc]
passwd=$hex
[admin]
PortNumber=${VNC_PORT}
HTTPConnect=0
AllowLoopback=1
LoopbackOnly=1
"@ | Set-Content -Path $ini -Encoding ASCII
  $bin = '"' + $exe + '" -inifile "' + $ini + '"'
}
sc.exe stop $svc 2>$null | Out-Null
sc.exe delete $svc 2>$null | Out-Null
$created = sc.exe create $svc binPath= $bin start= demand obj= LocalSystem
if ($LASTEXITCODE -ne 0) { throw "Unable to create temporary VNC service. The SSH account must be an administrator. $created" }
$started = sc.exe start $svc
if ($LASTEXITCODE -ne 0) {
  $action = New-ScheduledTaskAction -Execute $exe -Argument '-run'
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden
  Register-ScheduledTask -TaskName $svc -Action $action -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName $svc
}
$deadline = (Get-Date).AddSeconds(12)
$listening = $null
do {
  Start-Sleep -Milliseconds 400
  $listening = Get-NetTCPConnection -LocalPort ${VNC_PORT} -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -in @('127.0.0.1', '::1') }
  if (-not $listening) {
    $netstat = netstat -an | Select-String '127.0.0.1:${VNC_PORT}\\s+.*LISTENING'
    if ($netstat) { $listening = $netstat }
  }
} while (-not $listening -and (Get-Date) -lt $deadline)
if (-not $listening) { throw 'Temporary VNC service did not bind 127.0.0.1:${VNC_PORT}' }
Write-Output 'VNC_READY'
`.trim();
}

async function cleanupRemote(conn: Client, serviceName: string): Promise<void> {
  await execCommand(
    conn,
    powershellEncoded(`
$ErrorActionPreference = 'Continue'
$svc = '${psQuote(serviceName)}'
$remoteDir = '${REMOTE_DIR}'
$regPath = 'HKLM:\\SOFTWARE\\TightVNC\\Server'
$backupPath = Join-Path $remoteDir 'tightvnc-backup.reg'
sc.exe stop $svc 2>$null | Out-Null
sc.exe delete $svc 2>$null | Out-Null
Unregister-ScheduledTask -TaskName $svc -Confirm:$false -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($remoteDir, [StringComparison]::OrdinalIgnoreCase) } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
if (Test-Path $backupPath) {
  reg.exe import $backupPath | Out-Null
} elseif (Test-Path $regPath) {
  $other = Get-Service -Name 'tvnserver' -ErrorAction SilentlyContinue
  if (-not $other) { Remove-Item -Path 'HKLM:\\SOFTWARE\\TightVNC' -Recurse -Force -ErrorAction SilentlyContinue }
}
if (Test-Path $remoteDir) { Remove-Item -Recurse -Force $remoteDir -ErrorAction SilentlyContinue }
`),
  );
}

export { VNC_PORT, REMOTE_DIR };
