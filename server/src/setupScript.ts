import fs from "node:fs/promises";
import path from "node:path";
import { isIPv4 } from "./lanDiscovery.js";

export const PUBLIC_KEY_MARKER = "darktech-lab-key";
export const PLACEHOLDER_PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDarkTechLabPublicKeyPlaceholder darktech-lab-key";

export function normalizePublicKeyLine(raw: string): string {
  const line = raw
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.startsWith("ssh-"));
  if (!line) return "";
  if (line.includes(PUBLIC_KEY_MARKER)) return line;
  return `${line} ${PUBLIC_KEY_MARKER}`;
}

/** Base64 key material. Options may precede the key type. */
export function sshKeyBlob(publicKey: string): string {
  const parts = publicKey.trim().split(/\s+/);
  const typeIndex = parts.findIndex((part) => /^(ssh-|ecdsa-|sk-ssh-|sk-ecdsa-)/.test(part));
  if (typeIndex < 0) return "";
  return parts[typeIndex + 1] ?? "";
}

/**
 * Keep one canonical key line. An older copy of the same key material is removed
 * even when its comment is different, for example `darktech-zerotier-support`.
 */
export function dedupeAuthorizedKeys(lines: string[], canonicalKey: string): string[] {
  const canonical = canonicalKey.trim();
  const blob = sshKeyBlob(canonical);
  const kept = lines
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (line.includes(PUBLIC_KEY_MARKER)) return false;
      if (canonical && line === canonical) return false;
      if (blob && line.includes(blob)) return false;
      return true;
    });
  if (canonical) kept.push(canonical);
  return kept;
}

export async function readLabPublicKey(root: string, extraPaths: string[] = []): Promise<{ key: string; source: string; placeholder: boolean }> {
  const envPath = process.env.DARKTECH_SSH_PUBLIC_KEY_PATH?.trim();
  const candidates = [envPath, ...extraPaths, path.join(root, "config", "friends_zerotier_ed25519.pub"), path.join(root, "friends_zerotier_ed25519.pub")].filter(
    (item): item is string => Boolean(item),
  );
  for (const file of candidates) {
    try {
      const key = normalizePublicKeyLine(await fs.readFile(file, "utf8"));
      if (key) return { key, source: file, placeholder: false };
    } catch {
      // Missing key files fall through to the placeholder line.
    }
  }
  return { key: PLACEHOLDER_PUBLIC_KEY, source: "placeholder", placeholder: true };
}

export function zerotierPeerBlockRange(labZeroTierIp: string): string {
  if (!isIPv4(labZeroTierIp)) return "10.241.0.0/16";
  const parts = labZeroTierIp.split(".").map((part) => Number(part));
  const network = ((parts[0] ?? 0) << 24) | ((parts[1] ?? 0) << 16);
  const start = network >>> 0;
  const end = (network | 0xffff) >>> 0;
  const current = ((parts[0] ?? 0) << 24) | ((parts[1] ?? 0) << 16) | ((parts[2] ?? 0) << 8) | (parts[3] ?? 0);
  const ranges: string[] = [];
  if (current > start) ranges.push(`${intToIp(start)}-${intToIp(current - 1)}`);
  if (current < end) ranges.push(`${intToIp(current + 1)}-${intToIp(end)}`);
  return ranges.join(",") || "10.241.0.0/16";
}

function intToIp(value: number): string {
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join(".");
}

/** PowerShell the LAN mode writes. It removes access only after 30 days without a refresh. */
export function lanExpiryWatcherSource(publicKey = ""): string {
  const blob = sshKeyBlob(publicKey).replace(/'/g, "");
  const dropBlob = blob ? " -and ($_ -notlike ('*' + $blob + '*'))" : "";
  return [
    "$ErrorActionPreference = 'Continue'",
    "$path = 'C:\\ProgramData\\DarkTech\\lan-last-seen.txt'",
    "if (-not (Test-Path -LiteralPath $path)) { exit 0 }",
    "$raw = (Get-Content -LiteralPath $path -Raw).Trim()",
    "try { $seen = [datetime]::Parse($raw).ToUniversalTime() } catch { exit 0 }",
    "$age = (Get-Date).ToUniversalTime() - $seen",
    "if ($age -ge [timespan]::FromDays(30)) {",
    "  $marker = 'darktech-lab-key'",
    `  $blob = '${blob}'`,
    "  $adminKeys = 'C:\\ProgramData\\ssh\\administrators_authorized_keys'",
    "  if (Test-Path -LiteralPath $adminKeys) {",
    `    $kept = @(Get-Content -LiteralPath $adminKeys | Where-Object { $_ -and ($_ -notmatch $marker)${dropBlob} })`,
    "    Set-Content -LiteralPath $adminKeys -Value $kept -Encoding ascii",
    "  }",
    "  Get-ChildItem -Path 'C:\\Users' -Directory -ErrorAction SilentlyContinue | ForEach-Object {",
    "    $userKeys = Join-Path $_.FullName '.ssh\\authorized_keys'",
    "    if (Test-Path -LiteralPath $userKeys) {",
    `      $kept = @(Get-Content -LiteralPath $userKeys | Where-Object { $_ -and ($_ -notmatch $marker)${dropBlob} })`,
    "      Set-Content -LiteralPath $userKeys -Value $kept -Encoding ascii",
    "    }",
    "  }",
    "  netsh advfirewall firewall delete rule name=\"DarkTech-SSH-LAN\" | Out-Null",
    "  Unregister-ScheduledTask -TaskName 'DarkTech-LAN-Expiry' -Confirm:$false -ErrorAction SilentlyContinue",
    "  schtasks /Delete /TN \"DarkTech-LAN-Expiry\" /F | Out-Null",
    "  Remove-Item -LiteralPath 'C:\\ProgramData\\DarkTech' -Recurse -Force -ErrorAction SilentlyContinue",
    "}",
    "",
  ].join("\r\n");
}
