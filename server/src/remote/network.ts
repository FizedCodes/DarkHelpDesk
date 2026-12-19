import type { Client } from "ssh2";
import { execCommand, powershellEncoded } from "../ssh/client.js";
import { withSftp, sftpWriteFile, sftpReadFile } from "./sftp.js";
import { buildNetworkVerdict, parseWifiSignal, type RemoteDesktopReady } from "./verdict.js";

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
    band: "2.4 GHz" | "5/6 GHz" | null;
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
Write-Output '=== WIFI ==='
$build = [Environment]::OSVersion.Version.Build
$locationConsent = (Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\location' -Name 'Value' -ErrorAction SilentlyContinue).Value
if ($build -lt 26100 -or $locationConsent -eq 'Allow') {
  netsh wlan show interfaces
} else {
  Write-Output 'WLAN_SKIPPED=location-permission'
}
Write-Output '=== ADAPTERS ==='
Get-NetAdapter | Select-Object Name, InterfaceDescription, Status, LinkSpeed, MediaType | Format-List | Out-String -Width 200
Write-Output '=== GATEWAY ==='
$route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object RouteMetric, InterfaceMetric | Select-Object -First 1
$gw = if ($route) { $route.NextHop } else { '' }
Write-Output ("GATEWAY=" + $gw)
Write-Output '=== HOPS ==='
function Ping-Ms([string]$Target) {
  if (-not $Target) { return '' }
  $r = Test-Connection -ComputerName $Target -Count 1 -ErrorAction SilentlyContinue
  if ($r) { return [int]$r.ResponseTime } else { return 'fail' }
}
Write-Output ("HOP_GW=" + (Ping-Ms $gw))
Write-Output ("HOP_INET=" + (Ping-Ms '1.1.1.1'))
$dnsSw = [Diagnostics.Stopwatch]::StartNew()
try {
  $null = Resolve-DnsName 'cloudflare.com' -ErrorAction Stop
  Write-Output ("HOP_DNS=" + [int]$dnsSw.ElapsedMilliseconds)
} catch {
  Write-Output 'HOP_DNS=fail'
}
Write-Output '=== SPEED ==='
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

export async function runNetworkCheck(conn: Client): Promise<NetworkCheckResult> {
  const samples: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const started = Date.now();
    await execCommand(conn, "echo dhd-ping", { timeoutMs: 10_000 });
    samples.push(Date.now() - started);
  }
  const latencyMs = average(samples);
  const jitterMs = samples.length > 1 ? average(samples.slice(1).map((value, idx) => Math.abs(value - samples[idx]))) : 0;
  const sshMbps = await measureSftpThroughput(conn);
  const inspect = await execCommand(conn, powershellEncoded(INSPECT_SCRIPT), { timeoutMs: 30_000 });
  const raw = `${inspect.stdout}\n${inspect.stderr}`.trim();
  const wifi = parseWifiSignal(raw);
  const adapterType = detectAdapterType(raw);
  const link = parseLinkSpeed(raw);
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
    gatewayIp,
    hops,
    raw,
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
    await execCommand(conn, powershellEncoded(`Remove-Item -Force '${remote}' -ErrorAction SilentlyContinue`)).catch(() => undefined);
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

function detectAdapterType(raw: string): "Wi-Fi" | "Ethernet" | "Unknown" {
  if (/MediaType\s*:\s*.*802\.11|Wi-?Fi|Wireless/i.test(raw) || /SSID\s*:/i.test(raw)) return "Wi-Fi";
  if (/MediaType\s*:\s*.*802\.3|Ethernet/i.test(raw)) return "Ethernet";
  return "Unknown";
}

function parseLinkSpeed(raw: string): number | null {
  const match = raw.match(/LinkSpeed\s*:\s*([0-9.]+)\s*(Gbps|Mbps)/i);
  if (!match) return null;
  const value = Number(match[1]);
  return match[2].toLowerCase() === "gbps" ? value * 1000 : value;
}
