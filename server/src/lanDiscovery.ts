import { execFile } from "node:child_process";
import dns from "node:dns";
import net from "node:net";
import os from "node:os";
import type { FriendHost } from "./types.js";

export interface LanInterfaceInfo {
  name: string;
  address: string;
  netmask: string;
  cidr: number;
}

export interface LanDevice {
  ip: string;
  mac: string | null;
  hostname: string | null;
  sshOpen: boolean;
  alreadyInFleet: boolean;
  existingHostId: string | null;
}

export interface ArpEntry {
  ip: string;
  mac: string | null;
}

export interface LanDiscoveryResult {
  interfaces: LanInterfaceInfo[];
  labLanIp: string | null;
  devices: LanDevice[];
  timedOut: boolean;
}

export interface DiscoverDeps {
  networkInterfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[] | undefined>;
  readArp?: () => Promise<string>;
  probePort?: (ip: string, port: number, timeoutMs: number) => Promise<boolean>;
  resolveHostname?: (ip: string, timeoutMs: number) => Promise<string | null>;
  ping?: (ip: string, timeoutMs: number) => Promise<boolean>;
  enableSweep?: boolean;
  deadlineMs?: number;
}

const EXCLUDED_INTERFACE = /zerotier|tailscale|vethernet|wsl/i;

export function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

export function inCidr(ip: string, network: string, bits: number): boolean {
  const addr = ipv4ToInt(ip);
  const base = ipv4ToInt(network);
  if (addr == null || base == null || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (addr & mask) === (base & mask);
}

export function isIPv4(ip: string): boolean {
  return ipv4ToInt(ip) != null;
}

export function isLoopbackIp(ip: string): boolean {
  return inCidr(ip, "127.0.0.0", 8);
}

export function isLinkLocalIp(ip: string): boolean {
  return inCidr(ip, "169.254.0.0", 16);
}

export function isTailscaleIp(ip: string): boolean {
  return inCidr(ip, "100.64.0.0", 10);
}

export function isZeroTierIp(ip: string): boolean {
  return inCidr(ip, "10.241.0.0", 16);
}

export function isExcludedLanAddress(ip: string): boolean {
  return isLoopbackIp(ip) || isLinkLocalIp(ip) || isTailscaleIp(ip) || isZeroTierIp(ip);
}

export function isPrivateLanIp(ip: string): boolean {
  if (ipv4ToInt(ip) == null || isExcludedLanAddress(ip)) return false;
  return inCidr(ip, "10.0.0.0", 8) || inCidr(ip, "172.16.0.0", 12) || inCidr(ip, "192.168.0.0", 16);
}

export function isExcludedInterfaceName(name: string): boolean {
  return EXCLUDED_INTERFACE.test(name);
}

export function netmaskToCidr(mask: string): number {
  const value = ipv4ToInt(mask);
  if (value == null) return 24;
  const bits = (value >>> 0).toString(2);
  if (!/^1*0*$/.test(bits.padStart(32, "0"))) return 24;
  return bits.split("1").length - 1;
}

function isIpv4Family(family: string | number): boolean {
  return family === "IPv4" || family === 4;
}

export function selectLanInterfaces(table: NodeJS.Dict<os.NetworkInterfaceInfo[] | undefined>): LanInterfaceInfo[] {
  const results: LanInterfaceInfo[] = [];
  for (const [name, entries] of Object.entries(table)) {
    if (!entries || isExcludedInterfaceName(name)) continue;
    for (const entry of entries) {
      if (!isIpv4Family(entry.family) || entry.internal) continue;
      if (isExcludedLanAddress(entry.address) || !isPrivateLanIp(entry.address)) continue;
      results.push({
        name,
        address: entry.address,
        netmask: entry.netmask,
        cidr: netmaskToCidr(entry.netmask),
      });
    }
  }
  return results;
}

export function detectLabLanIp(table: NodeJS.Dict<os.NetworkInterfaceInfo[] | undefined> = os.networkInterfaces()): string | null {
  const rank = (ip: string) => (inCidr(ip, "192.168.0.0", 16) ? 0 : inCidr(ip, "10.0.0.0", 8) ? 1 : 2);
  const sorted = [...selectLanInterfaces(table)].sort((a, b) => rank(a.address) - rank(b.address) || a.name.localeCompare(b.name));
  return sorted[0]?.address ?? null;
}

export function detectLabZeroTierIp(table: NodeJS.Dict<os.NetworkInterfaceInfo[] | undefined> = os.networkInterfaces()): string | null {
  for (const [name, entries] of Object.entries(table)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (!isIpv4Family(entry.family)) continue;
      if (isZeroTierIp(entry.address)) return entry.address;
      if (/zerotier/i.test(name) && isIPv4(entry.address) && !isLoopbackIp(entry.address) && !isLinkLocalIp(entry.address)) {
        return entry.address;
      }
    }
  }
  return null;
}

export function subnetHosts(ip: string): string[] {
  const prefix = ip.split(".").slice(0, 3).join(".");
  const hosts: string[] = [];
  for (let octet = 1; octet <= 254; octet += 1) hosts.push(`${prefix}.${octet}`);
  return hosts;
}

export function sharesSlash24(ip: string, other: string): boolean {
  const left = ip.split(".");
  const right = other.split(".");
  return left.length === 4 && right.length === 4 && left[0] === right[0] && left[1] === right[1] && left[2] === right[2];
}

const MAC_RE = /\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/i;
const IP_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/;

export function normalizeMac(mac: string): string {
  return mac.toLowerCase().replace(/-/g, ":");
}

export function parseArpTable(text: string): ArpEntry[] {
  const found = new Map<string, string | null>();
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*interface:/i.test(line)) continue;
    const ip = line.match(IP_RE)?.[0];
    if (!ip || isExcludedLanAddress(ip)) continue;
    const macMatch = line.match(MAC_RE)?.[0];
    const mac = macMatch ? normalizeMac(macMatch) : null;
    if (mac === "ff:ff:ff:ff:ff:ff" || mac?.startsWith("01:00:5e")) continue;
    if (ip.endsWith(".255") || ip.endsWith(".0")) continue;
    if (mac) found.set(ip, mac);
    else if (!/<incomplete>|incomplete|failed/i.test(line) && !found.has(ip)) found.set(ip, null);
    else if (!found.has(ip)) found.set(ip, null);
  }
  return [...found.entries()].map(([ip, mac]) => ({ ip, mac }));
}

export function parseNbtstat(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z0-9][A-Za-z0-9._-]{0,62})\s+<00>\s+UNIQUE/i);
    if (!match?.[1]) continue;
    if (/^(workgroup|mshome|inet)$/i.test(match[1])) continue;
    return match[1];
  }
  return null;
}

export function probeTcpPort(ip: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: ip, port });
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(Math.max(40, timeoutMs));
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function execText(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: Math.max(50, timeoutMs), windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (_err, stdout, stderr) => {
        resolve(`${stdout ?? ""}\n${stderr ?? ""}`);
      },
    );
  });
}

export async function readSystemArpTable(timeoutMs = 1500): Promise<string> {
  if (process.platform === "win32") return execText("arp", ["-a"], timeoutMs);
  const neigh = await execText("ip", ["neigh"], timeoutMs);
  if (/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(neigh)) return neigh;
  return execText("arp", ["-an"], timeoutMs);
}

async function defaultPing(ip: string, timeoutMs: number): Promise<boolean> {
  const args = process.platform === "win32" ? ["-n", "1", "-w", String(Math.max(100, timeoutMs)), ip] : ["-c", "1", "-W", "1", ip];
  const output = await execText("ping", args, timeoutMs + 200);
  return /ttl=/i.test(output);
}

async function defaultResolveHostname(ip: string, timeoutMs: number): Promise<string | null> {
  // Hostname lookup is optional. Cap reverse DNS so a slow resolver cannot
  // consume the whole LAN scan deadline. Never run blocking nbtstat here:
  // `nbtstat -A` can stall ~13s and previously emptied the device list.
  const cap = Math.max(40, Math.min(400, timeoutMs));
  return withTimeout(
    dns.promises
      .reverse(ip)
      .then((names) => names[0]?.split(".")[0] ?? null)
      .catch(() => null),
    cap,
    null,
  );
}

export function withTimeout<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, Math.max(1, ms));
    timer.unref?.();
    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

export async function sweepSubnet(
  candidates: string[],
  budgetMs: number,
  ping: (ip: string, timeoutMs: number) => Promise<boolean>,
): Promise<string[]> {
  if (budgetMs < 40 || candidates.length === 0) return [];
  const started = Date.now();
  const live: string[] = [];
  let cursor = 0;
  const worker = async () => {
    while (Date.now() - started < budgetMs) {
      const current = cursor;
      cursor += 1;
      const ip = candidates[current];
      if (!ip) return;
      const left = budgetMs - (Date.now() - started);
      if (left < 40) return;
      try {
        if (await ping(ip, Math.min(300, left))) live.push(ip);
      } catch {
        // A single host that does not answer is not a scan failure.
      }
    }
  };
  const workers = Array.from({ length: Math.min(48, candidates.length) }, () => worker());
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(workers),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, budgetMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return live;
}

export function fleetMatch(
  ip: string,
  hosts: FriendHost[],
  hostname: string | null = null,
): { alreadyInFleet: boolean; existingHostId: string | null } {
  const hostKey = hostname?.trim().toLowerCase() ?? "";
  const hit = hosts.find((host) => {
    if (host.zerotierIp === ip || host.routes?.lab?.host === ip) return true;
    if (hostKey && host.hostname.trim().toLowerCase() === hostKey) return true;
    return false;
  });
  return { alreadyInFleet: Boolean(hit), existingHostId: hit?.id ?? null };
}

function ingestArpNeighbors(
  arpText: string,
  interfaces: LanInterfaceInfo[],
  known: Map<string, string | null>,
): void {
  for (const entry of parseArpTable(arpText)) {
    if (isExcludedLanAddress(entry.ip)) continue;
    if (!interfaces.some((item) => sharesSlash24(entry.ip, item.address))) continue;
    if (interfaces.some((item) => item.address === entry.ip)) continue;
    const previous = known.get(entry.ip);
    known.set(entry.ip, entry.mac ?? previous ?? null);
  }
}

function seedDevice(ip: string, mac: string | null, hosts: FriendHost[], hostname: string | null = null): LanDevice {
  const match = fleetMatch(ip, hosts, hostname);
  return {
    ip,
    mac,
    hostname,
    sshOpen: false,
    alreadyInFleet: match.alreadyInFleet,
    existingHostId: match.existingHostId,
  };
}

function snapshotDevices(devices: Map<string, LanDevice>): LanDevice[] {
  return [...devices.values()].sort(
    (a, b) => Number(b.sshOpen) - Number(a.sshOpen) || a.ip.localeCompare(b.ip, undefined, { numeric: true }),
  );
}

export async function discoverLan(hosts: FriendHost[], deps: DiscoverDeps = {}): Promise<LanDiscoveryResult> {
  const deadlineMs = deps.deadlineMs ?? 5000;
  const started = Date.now();
  const remaining = () => deadlineMs - (Date.now() - started);
  const interfaces = selectLanInterfaces((deps.networkInterfaces ?? os.networkInterfaces)());
  const labLanIp = detectLabLanIpFrom(interfaces);
  const readArp = async () =>
    deps.readArp ? deps.readArp() : readSystemArpTable(Math.max(200, Math.min(1500, remaining())));

  const known = new Map<string, string | null>();
  ingestArpNeighbors(await readArp(), interfaces, known);

  // Seed ARP neighbors immediately so a later ping/hostname timeout cannot
  // discard devices that the kernel already knew about.
  const devices = new Map<string, LanDevice>();
  for (const [ip, mac] of known) devices.set(ip, seedDevice(ip, mac, hosts));

  let timedOut = false;
  if (deps.enableSweep !== false && interfaces.length > 0 && remaining() > 250) {
    const candidates = interfaces.flatMap((item) => subnetHosts(item.address).filter((ip) => ip !== item.address && !known.has(ip)));
    const budget = Math.max(0, Math.min(remaining() - 200, 1500));
    const live = await sweepSubnet(candidates, budget, deps.ping ?? defaultPing);
    for (const ip of live) {
      if (!known.has(ip) && isPrivateLanIp(ip)) {
        known.set(ip, null);
        devices.set(ip, seedDevice(ip, null, hosts));
      }
    }
    if (remaining() > 80) {
      ingestArpNeighbors(await readArp(), interfaces, known);
      for (const [ip, mac] of known) {
        const existing = devices.get(ip);
        if (!existing) devices.set(ip, seedDevice(ip, mac, hosts));
        else if (mac && !existing.mac) devices.set(ip, { ...existing, mac });
      }
    }
    if (remaining() < 120) timedOut = true;
  }

  const probe = deps.probePort ?? probeTcpPort;
  const resolveHostname = deps.resolveHostname ?? defaultResolveHostname;
  const ips = [...devices.keys()];
  if (ips.length > 0 && remaining() > 40) {
    let timer: NodeJS.Timeout | undefined;
    const enrich = Promise.all(
      ips.map(async (ip) => {
        const current = devices.get(ip);
        if (!current) return;
        const probeTimeout = Math.max(40, Math.min(350, remaining()));
        const hostTimeout = Math.max(40, Math.min(400, remaining()));
        const [sshOpen, hostname] = await Promise.all([
          probe(ip, 22, probeTimeout).catch(() => false),
          remaining() > 40 ? resolveHostname(ip, hostTimeout).catch(() => null) : Promise.resolve(null),
        ]);
        const match = fleetMatch(ip, hosts, hostname ?? current.hostname);
        devices.set(ip, {
          ...current,
          hostname: hostname ?? current.hostname,
          sshOpen,
          alreadyInFleet: match.alreadyInFleet,
          existingHostId: match.existingHostId,
        });
      }),
    );
    await Promise.race([
      enrich,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, Math.max(1, remaining()));
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  } else if (ips.length > 0) {
    timedOut = true;
  }

  return { interfaces, labLanIp, devices: snapshotDevices(devices), timedOut };
}

function detectLabLanIpFrom(interfaces: LanInterfaceInfo[]): string | null {
  const rank = (ip: string) => (inCidr(ip, "192.168.0.0", 16) ? 0 : inCidr(ip, "10.0.0.0", 8) ? 1 : 2);
  return [...interfaces].sort((a, b) => rank(a.address) - rank(b.address) || a.name.localeCompare(b.name))[0]?.address ?? null;
}
