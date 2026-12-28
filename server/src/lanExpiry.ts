import type { Client } from "ssh2";
import type { FriendHost } from "./types.js";
import { execCommand, powershellCommand, type RemoteCommand } from "./ssh/client.js";

export function lanLastSeenScript(isoTimestamp: string): string {
  const stamp = isoTimestamp.replace(/[^0-9T:Z.+-]/g, "");
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "New-Item -ItemType Directory -Force -Path 'C:\\ProgramData\\DarkTech' | Out-Null",
    `Set-Content -LiteralPath 'C:\\ProgramData\\DarkTech\\lan-last-seen.txt' -Value '${stamp}' -Encoding ascii`,
    "Write-Output 'lan-last-seen updated'",
  ].join("\n");
}

type ExecFn = (conn: Client, command: RemoteCommand, options?: { timeoutMs?: number }) => Promise<unknown>;

/**
 * Best-effort sliding refresh for LAN hosts. Failures never block the session
 * that triggered the touch.
 */
export async function noteLanConnection(
  host: FriendHost,
  conn: Client,
  hosts: { touchLastConnected(id: string, iso: string): Promise<unknown> },
  exec: ExecFn = execCommand,
): Promise<void> {
  if (host.connectionMode !== "lan") return;
  const iso = new Date().toISOString();
  try {
    await exec(conn, powershellCommand(lanLastSeenScript(iso)), { timeoutMs: 8000 });
  } catch {
    // The dashboard timestamp still advances when the remote write cannot land.
  }
  try {
    await hosts.touchLastConnected(host.id, iso);
  } catch {
    // Inventory updates are best-effort.
  }
}
