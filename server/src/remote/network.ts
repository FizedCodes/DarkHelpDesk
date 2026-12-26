import type { Client } from "ssh2";
import { execCommand, powershellCommand } from "../ssh/client.js";
import { readLabZeroTierPathRaw } from "../zerotier/lab-peers.js";
import { withSftp, sftpWriteFile, sftpReadFile } from "./sftp.js";
import { buildNetworkVerdict, parseLinkSpeedMbps, parseWifiSignal, type RemoteDesktopReady } from "./verdict.js";

export interface NetworkCheckResult {
  latencyMs: number | null;
  jitterMs: number | null;
  sshMbps: number | null;
  internetMbps: number | null;
  readiness: RemoteDesktopReady;
  verdict: string;
  adapterType: "Wi-Fi" | "Ethernet" | "Unknown";
  linkRxMbps: number | null;
  linkTxMbps: number | null;
  wifi: {
    ssid: string | null;
    signalPercent: number | null;
    band: "2.4 GHz" | "5 GHz" | "6 GHz" | "5/6 GHz" | null;
  };
  adapterName: string | null;
  localIp: string | null;
  dnsServers: string[];
  zerotier: {
    path: "direct" | "relay" | "unknown";
    latencyMs: number | null;
    peer: string | null;
    detail: string | null;
  };
  gatewayIp: string | null;
  hops: {
    gatewayMs: number | null;
    internetMs: number | null;
    dnsMs: number | null;
    gatewayReachable: boolean;
    internetReachable: boolean;
    dnsOk: boolean;
  };
  raw: string;
}

export const INSPECT_SCRIPT = `
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
function Convert-LinkMbps([string]$Text) {
  if (-not $Text) { return '' }
  if ($Text -match '([0-9]+(?:\\.[0-9]+)?)\\s*Gbps') { return [string]([math]::Round([double]$matches[1] * 1000, 2)) }
  if ($Text -match '([0-9]+(?:\\.[0-9]+)?)\\s*Mbps') { return $matches[1] }
  if ($Text -match '([0-9]+(?:\\.[0-9]+)?)\\s*Kbps') { return [string]([math]::Round([double]$matches[1] / 1000, 3)) }
  return ''
}
$route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object RouteMetric, InterfaceMetric | Select-Object -First 1
$ifIndex = if ($route) { [int]$route.InterfaceIndex } else { $null }
$adapter = $null
if ($ifIndex) { $adapter = Get-NetAdapter -InterfaceIndex $ifIndex -ErrorAction SilentlyContinue }
if (-not $adapter -or $adapter.InterfaceDescription -match 'ZeroTier|Tailscale|Hyper-V|vEthernet|Loopback|VPN|TAP|WireGuard|Bluetooth|Virtual') {
  $adapter = Get-NetAdapter -ErrorAction SilentlyContinue |
    Where-Object { $_.Status -eq 'Up' -and $_.InterfaceDescription -notmatch 'ZeroTier|Tailscale|Hyper-V|vEthernet|Loopback|VPN|TAP|WireGuard|Bluetooth|Virtual' } |
    Select-Object -First 1
}
$media = [string]$adapter.MediaType
$desc = [string]$adapter.InterfaceDescription
$name = [string]$adapter.Name
$isWifi = $media -match '802\\.11|Native 802.11|Wireless' -or $desc -match 'Wi-?Fi|Wireless|802\\.11' -or $name -match 'Wi-?Fi|Wireless'
$isEth = -not $isWifi -and ($media -match '802\\.3|Ethernet' -or $desc -match 'Ethernet|Gigabit|Realtek|Intel' -or $name -match 'Ethernet')
Write-Output ("ADAPTER_NAME=" + $name)
Write-Output ("ADAPTER_DESC=" + $desc)
Write-Output ("ADAPTER_TYPE=" + $(if ($isWifi) { 'Wi-Fi' } elseif ($isEth) { 'Ethernet' } else { 'Unknown' }))
Write-Output ("LINK_TEXT=" + [string]$adapter.LinkSpeed)
Write-Output ("LINK_MBPS=" + (Convert-LinkMbps ([string]$adapter.LinkSpeed)))
if ($isWifi) {
  Write-Output '=== WIFI ==='
  $build = [Environment]::OSVersion.Version.Build
  $locationConsent = (Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\location' -Name 'Value' -ErrorAction SilentlyContinue).Value
  if ($build -lt 26100 -or $locationConsent -eq 'Allow') {
    $wlan = netsh wlan show interfaces | Out-String
    Write-Output $wlan
    if ($wlan -match '(?im)^\\s*SSID\\s*:\\s*(.+)$') { Write-Output ("WIFI_SSID=" + $matches[1].Trim()) }
    if ($wlan -match '(?im)^\\s*Signal\\s*:\\s*(\\d+)\\s*%') { Write-Output ("WIFI_SIGNAL=" + $matches[1]) }
    if ($wlan -match '(?im)^\\s*Band\\s*:\\s*(.+)$') {
      $bandText = $matches[1].Trim()
      if ($bandText -match '6') { Write-Output 'WIFI_BAND=6 GHz' }
      elseif ($bandText -match '5') { Write-Output 'WIFI_BAND=5 GHz' }
      elseif ($bandText -match '2\\.4') { Write-Output 'WIFI_BAND=2.4 GHz' }
    } elseif ($wlan -match '(?im)^\\s*Channel\\s*:\\s*(\\d+)') {
      $ch = [int]$matches[1]
      Write-Output ("WIFI_BAND=" + $(if ($ch -le 14) { '2.4 GHz' } elseif ($ch -ge 181) { '6 GHz' } else { '5 GHz' }))
    }
  } else {
    Write-Output 'WLAN_SKIPPED=location-permission'
  }
} else {
  Write-Output 'WIFI_SSID='
  Write-Output 'WIFI_SIGNAL='
  Write-Output 'WIFI_BAND='
}
$gw = if ($route) { $route.NextHop } else { '' }
Write-Output ("GATEWAY=" + $gw)
$localIp = ''
try {
  $localIp = [string](Get-NetIPAddress -InterfaceIndex $adapter.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty IPAddress)
} catch {}
Write-Output ("LOCAL_IP=" + $localIp)
$dns = @()
try {
  $dns = @(Get-DnsClientServerAddress -InterfaceIndex $adapter.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object -ExpandProperty ServerAddresses)
} catch {}
Write-Output ("DNS_SERVERS=" + ($dns -join ','))
Write-Output '=== ZEROTIER ==='
$ztOut = $null
$ztCandidates = @(
  @{ File = 'zerotier-cli'; Args = @('peers') },
  @{ File = 'C:\Program Files (x86)\ZeroTier\One\zerotier-cli.bat'; Args = @('peers') },
  @{ File = 'C:\Program Files\ZeroTier\One\zerotier-cli.bat'; Args = @('peers') },
  @{ File = 'C:\Program Files (x86)\ZeroTier\One\zerotier-one_x64.exe'; Args = @('-q', 'peers') },
  @{ File = 'C:\Program Files\ZeroTier\One\zerotier-one_x64.exe'; Args = @('-q', 'peers') }
)
foreach ($candidate in $ztCandidates) {
  try {
    if ($candidate.File -ne 'zerotier-cli' -and -not (Test-Path -LiteralPath $candidate.File)) { continue }
    $ztOut = & $candidate.File @($candidate.Args) 2>$null | Out-String
    if ($ztOut -and $ztOut.Trim()) { break }
  } catch {}
}
if ($ztOut -and $ztOut.Trim()) { Write-Output $ztOut } else { Write-Output 'ZEROTIER_CLI=unavailable' }
function Ping-Ms([string]$Target) {
  if (-not $Target) { return '' }
  $r = Test-Connection -ComputerName $Target -Count 1 -ErrorAction SilentlyContinue
  if ($r) { return [int]$r.ResponseTime } else { return 'fail' }
}
Write-Output ("HOP_GW=" + (Ping-Ms $gw))
Write-Output ("HOP_INET=" + (Ping-Ms '1.1.1.1'))
try { $null = [System.Net.Dns]::GetHostAddresses('cloudflare.com') } catch {}
$dnsSw = [Diagnostics.Stopwatch]::StartNew()
try {
  $null = [System.Net.Dns]::GetHostAddresses('cloudflare.com')
  Write-Output ("HOP_DNS=" + [int]$dnsSw.ElapsedMilliseconds)
} catch {
  Write-Output 'HOP_DNS=fail'
}
try {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $resp = Invoke-WebRequest -Uri 'https://speed.cloudflare.com/__down?bytes=1500000' -TimeoutSec 5 -UseBasicParsing
  $sw.Stop()
  $bytes = [int64]$resp.RawContentLength
  if ($sw.Elapsed.TotalSeconds -gt 0) {
    $mbps = [math]::Round((($bytes * 8) / 1MB) / $sw.Elapsed.TotalSeconds, 2)
  } else { $mbps = 0 }
  Write-Output ("INET_MBPS=" + $mbps)
} catch {
  Write-Output 'INET_MBPS=fail'
}
`.trim();

export function parseAdapterType(raw: string): "Wi-Fi" | "Ethernet" | "Unknown" {
  const structured = raw.match(/^ADAPTER_TYPE=(Wi-Fi|Ethernet|Unknown)/im)?.[1];
  if (structured === "Wi-Fi" || structured === "Ethernet" || structured === "Unknown") return structured;
  if (/ADAPTER_TYPE=Wi-Fi/i.test(raw) || (/SSID\s*:/i.test(raw) && !/ADAPTER_TYPE=Ethernet/i.test(raw))) return "Wi-Fi";
  if (/ADAPTER_TYPE=Ethernet/i.test(raw) || /MediaType\s*:\s*.*802\.3|Ethernet/i.test(raw)) return "Ethernet";
  return "Unknown";
}

export async function runNetworkCheck(
  conn: Client,
  options: { zerotierIp?: string; socks5Enabled?: boolean } = {},
): Promise<NetworkCheckResult> {
  const samples: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const started = Date.now();
    await execCommand(conn, "echo dhd-ping", { timeoutMs: 10_000 });
    samples.push(Date.now() - started);
  }
  const latencyMs = average(samples);
  const jitterMs = samples.length > 1 ? average(samples.slice(1).map((value, idx) => Math.abs(value - samples[idx]))) : 0;
  const sshMbps = await measureSftpThroughput(conn);
  const inspect = await execCommand(conn, powershellCommand(INSPECT_SCRIPT), { timeoutMs: 30_000 });
  const raw = `${inspect.stdout}\n${inspect.stderr}`.trim();
  const adapterType = parseAdapterType(raw);
  const wifi = adapterType === "Wi-Fi" ? parseWifiSignal(raw) : { ssid: null, signalPercent: null, band: null, radio: null };
  const link = parseLinkSpeedMbps(raw);
  const adapterName = raw.match(/^ADAPTER_NAME=(.*)$/im)?.[1]?.trim() || null;
  const localIp = raw.match(/^LOCAL_IP=([0-9.]+)/im)?.[1] ?? null;
  const dnsServers = (raw.match(/^DNS_SERVERS=(.*)$/im)?.[1] ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  let zerotier = parseZeroTierPath(raw);
  if (options.socks5Enabled === false && options.zerotierIp) {
    const lab = await readLabZeroTierPathRaw(options.zerotierIp);
    if (lab.peers) {
      const matched = lab.nodeId
        ? lab.peers
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line.toLowerCase().startsWith(lab.nodeId!))
        : null;
      zerotier = parseZeroTierPath(matched ?? lab.peers);
    }
  }
  const gatewayIp = raw.match(/GATEWAY=([0-9.]+)/)?.[1] ?? null;
  const gatewayMs = parseHop(raw, "HOP_GW");
  const internetMs = parseHop(raw, "HOP_INET");
  const dnsMs = parseHop(raw, "HOP_DNS");
  const internetMbpsRaw = raw.match(/INET_MBPS=([0-9.]+|fail)/)?.[1];
  const internetMbps = internetMbpsRaw && internetMbpsRaw !== "fail" ? Number(internetMbpsRaw) : null;
  const hops = {
    gatewayMs,
    internetMs,
    dnsMs,
    gatewayReachable: gatewayMs !== null,
    internetReachable: internetMs !== null,
    dnsOk: dnsMs !== null,
  };
  const verdict = buildNetworkVerdict({
    sshLatencyMs: latencyMs,
    sshJitterMs: jitterMs,
    sshMbps,
    adapterType,
    signalPercent: wifi.signalPercent,
    gatewayReachable: hops.gatewayReachable,
    internetReachable: hops.internetReachable,
    dnsOk: hops.dnsOk,
  });
  return {
    latencyMs,
    jitterMs,
    sshMbps,
    internetMbps,
    readiness: verdict.readiness,
    verdict: verdict.verdict,
    adapterType,
    linkRxMbps: link,
    linkTxMbps: link,
    wifi: { ssid: wifi.ssid, signalPercent: wifi.signalPercent, band: wifi.band },
    adapterName,
    localIp,
    dnsServers,
    zerotier,
    gatewayIp,
    hops,
    raw,
  };
}

export function parseZeroTierPath(raw: string): NetworkCheckResult["zerotier"] {
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const peerLines = lines.filter((line) => /^[0-9a-f]{10}\s/i.test(line) || /\b(DIRECT|RELAY)\b/i.test(line));
  const leafLines = peerLines.filter((line) => !/\bPLANET\b/i.test(line) && !/\bMOON\b/i.test(line));
  const pool = leafLines.length > 0 ? leafLines : peerLines;
  const direct = pool.find((line) => /\bDIRECT\b/i.test(line));
  const relay = pool.find((line) => /\bRELAY\b/i.test(line));
  const chosen = direct ?? relay ?? pool[0];
  if (!chosen) {
    return { path: "unknown", latencyMs: null, peer: null, detail: raw.includes("ZEROTIER_CLI=unavailable") ? "zerotier-cli unavailable" : null };
  }
  const latencyMatch =
    chosen.match(/\b(\d+)\s*ms\b/i) ??
    chosen.match(/\s(\d+)\s+(DIRECT|RELAY)\b/i) ??
    chosen.match(/\b(?:LEAF|PLANET|MOON)\s+(\d+)\b/i);
  const peer = chosen.split(/\s+/)[0] ?? null;
  return {
    path: /\bDIRECT\b/i.test(chosen) ? "direct" : /\bRELAY\b/i.test(chosen) ? "relay" : "unknown",
    latencyMs: latencyMatch ? Number(latencyMatch[1]) : null,
    peer,
    detail: chosen,
  };
}

async function measureSftpThroughput(conn: Client): Promise<number | null> {
  const remote = "C:\\Windows\\Temp\\dt-speed.bin";
  const payload = Buffer.alloc(256 * 1024, 7);
  try {
    const started = Date.now();
    await withSftp(conn, async (sftp) => {
      await sftpWriteFile(sftp, remote, payload);
      await sftpReadFile(sftp, remote);
    });
    const seconds = Math.max((Date.now() - started) / 1000, 0.001);
    return Number((((payload.length * 2 * 8) / 1_000_000) / seconds).toFixed(2));
  } catch {
    return null;
  } finally {
    await execCommand(conn, powershellCommand(`Remove-Item -Force '${remote}' -ErrorAction SilentlyContinue`), { timeoutMs: 15_000 }).catch(
      () => undefined,
    );
  }
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(1));
}

function parseHop(raw: string, key: string): number | null {
  const match = raw.match(new RegExp(`${key}=([0-9]+|fail)`));
  if (!match || match[1] === "fail") return null;
  return Number(match[1]);
}
