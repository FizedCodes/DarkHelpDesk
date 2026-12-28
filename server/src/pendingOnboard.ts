import { isPrivateLanIp, isTailscaleIp, isZeroTierIp } from "./lanDiscovery.js";
import { lanExpiryWatcherSource, sshKeyBlob, zerotierPeerBlockRange, PUBLIC_KEY_MARKER } from "./setupScript.js";
import type { FriendHost } from "./types.js";

export type OnboardMode = "lan" | "zerotier" | "tailscale";

export interface OnboardEndpoint {
  host: string;
  port: number;
}

export interface OnboardInventory {
  hostname: string;
  username: string;
  lanIp: string | null;
  openSshInstalled: boolean;
  openSshRunning: boolean;
  zerotierInstalled: boolean;
  zerotierJoined: boolean;
  zerotierIp: string | null;
  tailscaleInstalled: boolean;
  tailscaleConnected: boolean;
  tailscaleIp: string | null;
  alreadyInFleet: boolean;
  existingHostId: string | null;
}

export interface OnboardApplyInput {
  mode: OnboardMode;
  publicKey: string;
  labLanIp: string;
  labZeroTierIp: string;
  zerotierNetworkId: string;
}

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,253}$/;

export function parseOnboardTarget(raw: string): OnboardEndpoint {
  const trimmed = raw.trim();
  if (!trimmed || /[\s"'`\\]/.test(trimmed)) {
    throw Object.assign(new Error("Enter a LAN address or temporary tunnel host"), { status: 400 });
  }
  const match = trimmed.match(/^(.*):(\d{1,5})$/);
  if (match?.[1] && match[2]) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !HOST_RE.test(match[1])) {
      throw Object.assign(new Error("Enter a host and port such as 192.168.5.10:22"), { status: 400 });
    }
    return { host: match[1], port };
  }
  if (!HOST_RE.test(trimmed)) {
    throw Object.assign(new Error("Enter a LAN address or temporary tunnel host"), { status: 400 });
  }
  return { host: trimmed, port: 22 };
}

export function onboardProbeScript(): string {
  return [
    "$ErrorActionPreference = 'Continue'",
    "Write-Output ('HOSTNAME=' + $env:COMPUTERNAME)",
    "Write-Output ('USERNAME=' + $env:USERNAME)",
    "$lanIp = ''",
    "$addrs = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue)",
    "foreach ($addr in $addrs) {",
    "  $ip = [string]$addr.IPAddress",
    "  if ($ip -like '127.*' -or $ip -like '169.254.*' -or $ip -like '100.*' -or $ip -like '10.241.*') { continue }",
    "  $lanIp = $ip",
    "  break",
    "}",
    "Write-Output ('LAN_IP=' + $lanIp)",
    "$svc = Get-Service sshd -ErrorAction SilentlyContinue",
    "Write-Output ('OPENSSH_INSTALLED=' + $(if ($svc) { '1' } else { '0' }))",
    "Write-Output ('OPENSSH_RUNNING=' + $(if ($svc -and $svc.Status -eq 'Running') { '1' } else { '0' }))",
    "$ztCli = $null",
    "$x86 = ${env:ProgramFiles(x86)}",
    "foreach ($candidate in @(\"$x86\\ZeroTier\\One\\zerotier-cli.bat\", \"$env:ProgramFiles\\ZeroTier\\One\\zerotier-cli.bat\")) {",
    "  if ($candidate -and (Test-Path -LiteralPath $candidate)) { $ztCli = $candidate }",
    "}",
    "Write-Output ('ZEROTIER_INSTALLED=' + $(if ($ztCli) { '1' } else { '0' }))",
    "$ztJoined = '0'",
    "$ztIp = ''",
    "if ($ztCli) {",
    "  $list = & $ztCli listnetworks 2>$null | Out-String",
    "  if ($list -match '(10\\.241\\.\\d{1,3}\\.\\d{1,3})') { $ztIp = $Matches[1]; $ztJoined = '1' }",
    "}",
    "Write-Output ('ZEROTIER_JOINED=' + $ztJoined)",
    "Write-Output ('ZEROTIER_IP=' + $ztIp)",
    "$ts = Get-Command tailscale -ErrorAction SilentlyContinue",
    "Write-Output ('TAILSCALE_INSTALLED=' + $(if ($ts) { '1' } else { '0' }))",
    "$tsUp = '0'",
    "$tsIp = ''",
    "if ($ts) {",
    "  & tailscale status 1>$null 2>$null",
    "  if ($LASTEXITCODE -eq 0) { $tsUp = '1' }",
    "  $ipText = & tailscale ip -4 2>$null | Select-Object -First 1",
    "  if ($ipText) { $tsIp = \"$ipText\".Trim() }",
    "}",
    "Write-Output ('TAILSCALE_CONNECTED=' + $tsUp)",
    "Write-Output ('TAILSCALE_IP=' + $tsIp)",
  ].join("\n");
}

function field(map: Map<string, string>, key: string): string {
  return (map.get(key) ?? "").trim();
}

function flag(value: string): boolean {
  return value === "1" || /^true$/i.test(value);
}

export function parseOnboardInventory(stdout: string, hosts: FriendHost[], endpointHost: string): OnboardInventory {
  const map = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const index = line.indexOf("=");
    if (index <= 0) continue;
    map.set(line.slice(0, index).trim(), line.slice(index + 1).trim());
  }
  const lanIp = field(map, "LAN_IP") || null;
  const zerotierIp = field(map, "ZEROTIER_IP") || null;
  const tailscaleIp = field(map, "TAILSCALE_IP") || null;
  const addresses = [endpointHost, lanIp, zerotierIp, tailscaleIp].filter((item): item is string => Boolean(item));
  const existing = hosts.find((host) => addresses.includes(host.zerotierIp) || addresses.includes(host.routes?.lab?.host));
  return {
    hostname: field(map, "HOSTNAME"),
    username: field(map, "USERNAME"),
    lanIp,
    openSshInstalled: flag(field(map, "OPENSSH_INSTALLED")),
    openSshRunning: flag(field(map, "OPENSSH_RUNNING")),
    zerotierInstalled: flag(field(map, "ZEROTIER_INSTALLED")),
    zerotierJoined: flag(field(map, "ZEROTIER_JOINED")),
    zerotierIp,
    tailscaleInstalled: flag(field(map, "TAILSCALE_INSTALLED")),
    tailscaleConnected: flag(field(map, "TAILSCALE_CONNECTED")),
    tailscaleIp,
    alreadyInFleet: Boolean(existing),
    existingHostId: existing?.id ?? null,
  };
}

function keyInstallPowerShell(publicKey: string): string[] {
  const key = publicKey.replace(/'/g, "''");
  const blob = sshKeyBlob(publicKey).replace(/'/g, "''");
  return [
    "$svc = Get-Service sshd -ErrorAction SilentlyContinue",
    "if (-not $svc) {",
    "  Add-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0' | Out-Null",
    "} else {",
    "  Write-Output 'OpenSSH Server already installed — linking to DarkHelpDesk'",
    "}",
    "Set-Service -Name sshd -StartupType Automatic",
    "Start-Service sshd",
    "$cfg = 'C:\\ProgramData\\ssh\\sshd_config'",
    "if (Test-Path -LiteralPath $cfg) {",
    "  $c = @(Get-Content -LiteralPath $cfg)",
    "  $c = $c | ForEach-Object {",
    "    if ($_ -match '^\\s*#?\\s*PasswordAuthentication\\s+') { 'PasswordAuthentication no' }",
    "    elseif ($_ -match '^\\s*#?\\s*PubkeyAuthentication\\s+') { 'PubkeyAuthentication yes' }",
    "    else { $_ }",
    "  }",
    "  if ($c -notcontains 'PasswordAuthentication no') { $c += 'PasswordAuthentication no' }",
    "  if ($c -notcontains 'PubkeyAuthentication yes') { $c += 'PubkeyAuthentication yes' }",
    "  Set-Content -LiteralPath $cfg -Value $c -Encoding ascii",
    "}",
    `$key = '${key}'`,
    `$blob = '${blob}'`,
    `$marker = '${PUBLIC_KEY_MARKER}'`,
    "function Add-Key([string]$Path) {",
    "  $dir = Split-Path -Parent $Path",
    "  if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }",
    "  $lines = @()",
    "  if (Test-Path -LiteralPath $Path) { $lines = @(Get-Content -LiteralPath $Path) }",
    "  $kept = @($lines | Where-Object { $_ -and ($_ -notmatch [regex]::Escape($marker)) -and ($_ -ne $key) -and ((-not $blob) -or ($_ -notlike ('*' + $blob + '*'))) })",
    "  $kept += $key",
    "  Set-Content -LiteralPath $Path -Value $kept -Encoding ascii",
    "}",
    "Add-Key 'C:\\ProgramData\\ssh\\administrators_authorized_keys'",
    "Add-Key (Join-Path $env:USERPROFILE '.ssh\\authorized_keys')",
    "icacls 'C:\\ProgramData\\ssh\\administrators_authorized_keys' /inheritance:r | Out-Null",
    "icacls 'C:\\ProgramData\\ssh\\administrators_authorized_keys' /grant 'SYSTEM:(F)' | Out-Null",
    "icacls 'C:\\ProgramData\\ssh\\administrators_authorized_keys' /grant 'Administrators:(F)' | Out-Null",
    "Restart-Service sshd",
  ];
}

export function buildOnboardApplyScript(input: OnboardApplyInput): string {
  const lines = ["$ErrorActionPreference = 'Continue'", ...keyInstallPowerShell(input.publicKey)];
  if (input.mode === "lan") {
    lines.push(
      `netsh advfirewall firewall delete rule name="DarkTech-SSH-LAN" | Out-Null`,
      `netsh advfirewall firewall add rule name="DarkTech-SSH-LAN" dir=in action=allow protocol=TCP localport=22 remoteip=${input.labLanIp}/32`,
      "New-Item -ItemType Directory -Force -Path 'C:\\ProgramData\\DarkTech' | Out-Null",
      "Set-Content -LiteralPath 'C:\\ProgramData\\DarkTech\\lan-last-seen.txt' -Value ((Get-Date).ToUniversalTime().ToString('o')) -Encoding ascii",
      "@'",
      lanExpiryWatcherSource(input.publicKey).replace(/\r\n/g, "\n").replace(/\n$/, ""),
      "'@ | Set-Content -LiteralPath 'C:\\ProgramData\\DarkTech\\check-expiry.ps1' -Encoding ascii",
      "schtasks /Create /TN \"DarkTech-LAN-Expiry\" /SC DAILY /ST 03:15 /RU SYSTEM /RL HIGHEST /F /TR \"powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\\ProgramData\\DarkTech\\check-expiry.ps1\" | Out-Null",
      "Write-Output 'LAN ready — 30-day auto-expiry'",
      "$lanIp = ''",
      "foreach ($addr in @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue)) {",
      "  $ip = [string]$addr.IPAddress",
      "  if ($ip -like '127.*' -or $ip -like '169.254.*' -or $ip -like '100.*' -or $ip -like '10.241.*') { continue }",
      "  $lanIp = $ip",
      "  break",
      "}",
      "Write-Output ('LAN_IP=' + $lanIp)",
    );
  } else if (input.mode === "zerotier") {
    const block = zerotierPeerBlockRange(input.labZeroTierIp);
    lines.push(
      "$ztCli = $null",
      "$list = ''",
      "$x86 = ${env:ProgramFiles(x86)}",
      "foreach ($candidate in @(\"$x86\\ZeroTier\\One\\zerotier-cli.bat\", \"$env:ProgramFiles\\ZeroTier\\One\\zerotier-cli.bat\")) {",
      "  if ($candidate -and (Test-Path -LiteralPath $candidate)) { $ztCli = $candidate }",
      "}",
      "if ($ztCli) {",
      "  $list = & $ztCli listnetworks 2>$null | Out-String",
      `  if ($list -and $list.Contains('${input.zerotierNetworkId}')) {`,
      "    Write-Output 'ZeroTier already installed & joined — ready to link'",
      "    Write-Output 'ZeroTier already joined — linking to DarkHelpDesk'",
      "  } else {",
      "    Write-Output 'ZeroTier already installed — ready to link'",
      `    & $ztCli join '${input.zerotierNetworkId}'`,
      "    $list = & $ztCli listnetworks 2>$null | Out-String",
      "  }",
      "} else {",
      "  winget install --id ZeroTier.ZeroTierOne -e --accept-package-agreements --accept-source-agreements",
      "  $ztCli = \"$env:ProgramFiles\\ZeroTier\\One\\zerotier-cli.bat\"",
      `  if (Test-Path -LiteralPath $ztCli) { & $ztCli join '${input.zerotierNetworkId}'; $list = & $ztCli listnetworks 2>$null | Out-String }`,
      "}",
      "if ($list -match '(10\\.241\\.\\d{1,3}\\.\\d{1,3})') { Write-Output ('ZEROTIER_IP=' + $Matches[1]) }",
      "netsh advfirewall firewall delete rule name=\"DarkTech-SSH-ZT\" | Out-Null",
      "netsh advfirewall firewall delete rule name=\"DarkTech-SSH-ZT-BlockPeers\" | Out-Null",
      `netsh advfirewall firewall add rule name="DarkTech-SSH-ZT" dir=in action=allow protocol=TCP localport=22 remoteip=${input.labZeroTierIp}`,
      `netsh advfirewall firewall add rule name="DarkTech-SSH-ZT-BlockPeers" dir=in action=block protocol=TCP localport=22 remoteip=${block}`,
    );
  } else {
    lines.push(
      "$ts = Get-Command tailscale -ErrorAction SilentlyContinue",
      "if ($ts) {",
      "  Write-Output 'Tailscale already connected — ready to link'",
      "  & tailscale status 1>$null 2>$null",
      "  if ($LASTEXITCODE -eq 0) {",
      "    Write-Output 'Tailscale already connected — linking to DarkHelpDesk'",
      "  } else {",
      "    & tailscale up",
      "  }",
      "} else {",
      "  winget install --id Tailscale.Tailscale -e --accept-package-agreements --accept-source-agreements",
      "  & tailscale up",
      "}",
      "$tsIp = & tailscale ip -4 2>$null | Select-Object -First 1",
      "if ($tsIp) { Write-Output ('TAILSCALE_IP=' + \"$tsIp\".Trim()) }",
      "netsh advfirewall firewall delete rule name=\"DarkTech-SSH-TS\" | Out-Null",
      "netsh advfirewall firewall add rule name=\"DarkTech-SSH-TS\" dir=in action=allow protocol=TCP localport=22 remoteip=100.64.0.0/10",
    );
  }
  lines.push("Write-Output 'ONBOARD_APPLY_DONE'");
  return lines.join("\n");
}

export function sanitizeHostname(value: string, fallback: string): string {
  const raw = value.split(".")[0]?.replace(/[^A-Za-z0-9._-]/g, "") ?? "";
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(raw)) return raw;
  const next = fallback.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+/, "");
  return (/^[A-Za-z0-9]/.test(next) ? next : `pc-${next}`).slice(0, 63);
}

export function addressForMode(mode: OnboardMode, inventory: OnboardInventory, endpoint: OnboardEndpoint, stdout = ""): string {
  const extra = parseOnboardInventory(stdout, [], endpoint.host);
  if (mode === "lan") {
    const lan = inventory.lanIp || extra.lanIp;
    if (lan && isPrivateLanIp(lan)) return lan;
    if (isPrivateLanIp(endpoint.host)) return endpoint.host;
    throw Object.assign(new Error("This PC did not report a private LAN address"), { status: 400 });
  }
  if (mode === "zerotier") {
    const ip = extra.zerotierIp || inventory.zerotierIp;
    if (ip && isZeroTierIp(ip)) return ip;
    throw Object.assign(new Error("ZeroTier is not joined yet, so there is no 10.241 address to save"), { status: 400 });
  }
  const ip = extra.tailscaleIp || inventory.tailscaleIp;
  if (ip && isTailscaleIp(ip)) return ip;
  throw Object.assign(new Error("Tailscale is not connected yet, so there is no 100.64 address to save"), { status: 400 });
}

export function linkSummary(inventory: OnboardInventory): string[] {
  const notes: string[] = [];
  if (inventory.zerotierInstalled && inventory.zerotierJoined) notes.push("ZeroTier already installed & joined — ready to link");
  else if (inventory.zerotierInstalled) notes.push("ZeroTier already installed — ready to link");
  if (inventory.tailscaleInstalled && inventory.tailscaleConnected) notes.push("Tailscale already connected — ready to link");
  else if (inventory.tailscaleInstalled) notes.push("Tailscale already installed — ready to link");
  if (inventory.lanIp) notes.push("LAN ready — 30-day auto-expiry");
  if (inventory.openSshInstalled) notes.push(inventory.openSshRunning ? "OpenSSH Server already running" : "OpenSSH Server already installed");
  return notes;
}

