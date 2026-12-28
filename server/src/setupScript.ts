import fs from "node:fs/promises";
import path from "node:path";
import { isIPv4 } from "./lanDiscovery.js";

export const DEFAULT_LAB_ZEROTIER_IP = "10.241.72.0";
export const DEFAULT_ZEROTIER_NETWORK_ID = "2873fd00f2a7b6d9";
export const SETUP_SCRIPT_FILENAME = "DarkTech-Support-Setup.bat";
export const PUBLIC_KEY_MARKER = "darktech-lab-key";
export const PLACEHOLDER_PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDarkTechLabPublicKeyPlaceholder darktech-lab-key";

const NETWORK_ID_RE = /^[0-9a-fA-F]{16}$/;

export interface SetupScriptInput {
  labLanIp: string;
  labZeroTierIp: string;
  zerotierNetworkId: string;
  publicKey: string;
}

export function normalizePublicKeyLine(raw: string): string {
  const line = raw
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.startsWith("ssh-"));
  if (!line) return "";
  if (line.includes(PUBLIC_KEY_MARKER)) return line;
  return `${line} ${PUBLIC_KEY_MARKER}`;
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

export function assertSetupInput(input: SetupScriptInput): void {
  if (!isIPv4(input.labLanIp)) throw Object.assign(new Error("Lab LAN IP must be an IPv4 address"), { status: 400 });
  if (!isIPv4(input.labZeroTierIp)) throw Object.assign(new Error("Lab ZeroTier IP must be an IPv4 address"), { status: 400 });
  if (!NETWORK_ID_RE.test(input.zerotierNetworkId)) {
    throw Object.assign(new Error("ZeroTier network ID must be 16 hex characters"), { status: 400 });
  }
  if (!input.publicKey.startsWith("ssh-") || /[\r\n"%&|<>^!]/.test(input.publicKey)) {
    throw Object.assign(new Error("SSH public key contains unsupported characters"), { status: 400 });
  }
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
export function lanExpiryWatcherSource(): string {
  return [
    "$ErrorActionPreference = 'Continue'",
    "$path = 'C:\\ProgramData\\DarkTech\\lan-last-seen.txt'",
    "if (-not (Test-Path -LiteralPath $path)) { exit 0 }",
    "$raw = (Get-Content -LiteralPath $path -Raw).Trim()",
    "try { $seen = [datetime]::Parse($raw).ToUniversalTime() } catch { exit 0 }",
    "$age = (Get-Date).ToUniversalTime() - $seen",
    "if ($age -ge [timespan]::FromDays(30)) {",
    "  $marker = 'darktech-lab-key'",
    "  $adminKeys = 'C:\\ProgramData\\ssh\\administrators_authorized_keys'",
    "  if (Test-Path -LiteralPath $adminKeys) {",
    "    $kept = @(Get-Content -LiteralPath $adminKeys | Where-Object { $_ -and ($_ -notmatch $marker) })",
    "    Set-Content -LiteralPath $adminKeys -Value $kept -Encoding ascii",
    "  }",
    "  Get-ChildItem -Path 'C:\\Users' -Directory -ErrorAction SilentlyContinue | ForEach-Object {",
    "    $userKeys = Join-Path $_.FullName '.ssh\\authorized_keys'",
    "    if (Test-Path -LiteralPath $userKeys) {",
    "      $kept = @(Get-Content -LiteralPath $userKeys | Where-Object { $_ -and ($_ -notmatch $marker) })",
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

export function escapeBatEcho(line: string): string {
  return line.replace(/[\^&|<>()]/g, (ch) => `^${ch}`);
}

export function batEchoBlock(target: string, source: string): string {
  const lines = source.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const body = lines
    .map((line) => (line.length === 0 ? "echo." : `echo ${escapeBatEcho(line)}`))
    .join("\r\n");
  return `> "${target}" (\r\n${body}\r\n)`;
}

export function generateSetupBat(input: SetupScriptInput): string {
  assertSetupInput(input);
  const blockRange = zerotierPeerBlockRange(input.labZeroTierIp);
  const watcher = batEchoBlock("C:\\ProgramData\\DarkTech\\check-expiry.ps1", lanExpiryWatcherSource());
  const lines = [
    "@echo off",
    "setlocal EnableExtensions",
    "cd /d \"%~dp0\"",
    "rem DarkTech Support Setup. Run this on the target PC. Three install modes only.",
    "net session >nul 2>&1",
    "if not \"%errorlevel%\"==\"0\" (",
    "  powershell.exe -NoProfile -NonInteractive -Command \"Start-Process -FilePath '%~f0' -Verb RunAs\"",
    "  exit /b",
    ")",
    `set "LAB_LAN_IP=${input.labLanIp}"`,
    `set "LAB_ZT_IP=${input.labZeroTierIp}"`,
    `set "ZT_NETWORK_ID=${input.zerotierNetworkId}"`,
    `set "ZT_BLOCK_RANGE=${blockRange}"`,
    `set "DARKTECH_PUBKEY=${input.publicKey}"`,
    "goto Menu",
    "",
    ":InstallOpenSsh",
    "echo Installing OpenSSH Server and starting sshd...",
    "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command \"Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 | Out-Null; Set-Service -Name sshd -StartupType Automatic; Start-Service sshd\"",
    "echo Enforcing public key authentication...",
    "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command \"$p='C:\\ProgramData\\ssh\\sshd_config'; if (Test-Path -LiteralPath $p) { $c = @(Get-Content -LiteralPath $p); $c = $c | ForEach-Object { if ($_ -match '^\\s*#?\\s*PasswordAuthentication\\s+') { 'PasswordAuthentication no' } elseif ($_ -match '^\\s*#?\\s*PubkeyAuthentication\\s+') { 'PubkeyAuthentication yes' } else { $_ } }; if ($c -notcontains 'PasswordAuthentication no') { $c += 'PasswordAuthentication no' }; if ($c -notcontains 'PubkeyAuthentication yes') { $c += 'PubkeyAuthentication yes' }; Set-Content -LiteralPath $p -Value $c -Encoding ascii }\"",
    "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command \"$key=$env:DARKTECH_PUBKEY; function Add-Key([string]$Path) { $dir = Split-Path -Parent $Path; if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }; $lines = @(); if (Test-Path -LiteralPath $Path) { $lines = @(Get-Content -LiteralPath $Path) }; $kept = @($lines | Where-Object { $_ -and ($_ -notmatch 'darktech-lab-key') -and ($_ -ne $key) }); $kept += $key; Set-Content -LiteralPath $Path -Value $kept -Encoding ascii }; Add-Key 'C:\\ProgramData\\ssh\\administrators_authorized_keys'; Add-Key (Join-Path $env:USERPROFILE '.ssh\\authorized_keys'); icacls 'C:\\ProgramData\\ssh\\administrators_authorized_keys' /inheritance:r | Out-Null; icacls 'C:\\ProgramData\\ssh\\administrators_authorized_keys' /grant 'SYSTEM:(F)' | Out-Null; icacls 'C:\\ProgramData\\ssh\\administrators_authorized_keys' /grant 'Administrators:(F)' | Out-Null\"",
    "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command \"Restart-Service sshd\"",
    "exit /b 0",
    "",
    ":Menu",
    "echo.",
    "echo DarkTech Support Setup",
    "echo [1] Local Network (LAN) — 30-Day Auto-Expiry (Software KVM)",
    "echo [2] ZeroTier (Remote Support — Isolated)",
    "echo [3] Tailscale (Personal / Trusted)",
    "echo.",
    "set /p MODE=Choose 1, 2, or 3: ",
    "if \"%MODE%\"==\"1\" goto ModeLan",
    "if \"%MODE%\"==\"2\" goto ModeZT",
    "if \"%MODE%\"==\"3\" goto ModeTS",
    "echo Choose 1, 2, or 3.",
    "goto Menu",
    "",
    ":ModeLan",
    "call :InstallOpenSsh",
    "netsh advfirewall firewall delete rule name=\"DarkTech-SSH-LAN\" >nul 2>&1",
    "netsh advfirewall firewall add rule name=\"DarkTech-SSH-LAN\" dir=in action=allow protocol=TCP localport=22 remoteip=%LAB_LAN_IP%/32",
    "mkdir \"C:\\ProgramData\\DarkTech\" >nul 2>&1",
    "powershell.exe -NoProfile -NonInteractive -Command \"Set-Content -LiteralPath 'C:\\ProgramData\\DarkTech\\lan-last-seen.txt' -Value ((Get-Date).ToUniversalTime().ToString('o')) -Encoding ascii\"",
    watcher,
    "schtasks /Create /TN \"DarkTech-LAN-Expiry\" /SC DAILY /ST 03:15 /RU SYSTEM /RL HIGHEST /F /TR \"powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\\ProgramData\\DarkTech\\check-expiry.ps1\"",
    "echo LAN support installed. Access expires after 30 days without a DarkHelpDesk connection.",
    "goto Finish",
    "",
    ":ModeZT",
    "if exist \"%ProgramFiles(x86)%\\ZeroTier\\One\\zerotier-cli.bat\" goto JoinZT",
    "if exist \"%ProgramFiles%\\ZeroTier\\One\\zerotier-cli.bat\" goto JoinZT",
    "echo Installing ZeroTier One...",
    "winget install --id ZeroTier.ZeroTierOne -e --accept-package-agreements --accept-source-agreements",
    ":JoinZT",
    "if exist \"%ProgramFiles(x86)%\\ZeroTier\\One\\zerotier-cli.bat\" (",
    "  call \"%ProgramFiles(x86)%\\ZeroTier\\One\\zerotier-cli.bat\" join %ZT_NETWORK_ID%",
    ") else if exist \"%ProgramFiles%\\ZeroTier\\One\\zerotier-cli.bat\" (",
    "  call \"%ProgramFiles%\\ZeroTier\\One\\zerotier-cli.bat\" join %ZT_NETWORK_ID%",
    ") else (",
    "  echo ZeroTier CLI was not found. Install ZeroTier One, then run this script again.",
    ")",
    "call :InstallOpenSsh",
    "netsh advfirewall firewall delete rule name=\"DarkTech-SSH-ZT\" >nul 2>&1",
    "netsh advfirewall firewall delete rule name=\"DarkTech-SSH-ZT-BlockPeers\" >nul 2>&1",
    "netsh advfirewall firewall add rule name=\"DarkTech-SSH-ZT\" dir=in action=allow protocol=TCP localport=22 remoteip=%LAB_ZT_IP%",
    "netsh advfirewall firewall add rule name=\"DarkTech-SSH-ZT-BlockPeers\" dir=in action=block protocol=TCP localport=22 remoteip=%ZT_BLOCK_RANGE%",
    "echo ZeroTier support installed. Port 22 is locked to the Lab ZeroTier IP and other ZeroTier peers stay blocked.",
    "goto Finish",
    "",
    ":ModeTS",
    "where tailscale >nul 2>&1",
    "if errorlevel 1 (",
    "  echo Installing Tailscale...",
    "  winget install --id Tailscale.Tailscale -e --accept-package-agreements --accept-source-agreements",
    ")",
    "where tailscale >nul 2>&1",
    "if errorlevel 1 (",
    "  echo Tailscale CLI was not found. Install Tailscale, then run this script again.",
    "  goto Finish",
    ")",
    "tailscale status >nul 2>&1",
    "if errorlevel 1 (",
    "  echo Sign in to Tailscale if a login window opens.",
    "  tailscale up",
    ")",
    "call :InstallOpenSsh",
    "netsh advfirewall firewall delete rule name=\"DarkTech-SSH-TS\" >nul 2>&1",
    "netsh advfirewall firewall add rule name=\"DarkTech-SSH-TS\" dir=in action=allow protocol=TCP localport=22 remoteip=100.64.0.0/10",
    "echo Tailscale support installed. Port 22 is locked to the Tailscale CGNAT range.",
    "goto Finish",
    "",
    ":Finish",
    "echo.",
    "echo Setup finished. This window closes in 10 seconds.",
    "timeout /t 10",
    "exit",
    "",
  ];
  return lines.join("\r\n");
}
