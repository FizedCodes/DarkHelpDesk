import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isPrivateLanIp, isTailscaleIp } from "../lanDiscovery.js";
import type { FriendHost } from "../types.js";
import type { HostStore } from "../hosts/store.js";
import { ZEROTIER_IP_RE, isIpv6Address } from "../hosts/schema.js";
import { looksLikeOpenSshPublicKey } from "./keys.js";
import type { Dc2Registry } from "./registry.js";
import type { ConnectivitySettings, ConnectivityStore } from "./settings.js";
import { appendAuthorizedKeyLine, LAB_AUTHORIZED_KEYS, removeAuthorizedKeyLine } from "./authorized.js";
import { companionConfigJson, type Dc2BundleSettings } from "./bundle.js";
import { utils } from "ssh2";
import { z } from "zod";

export const ENROLL_SSH_PORT = 47822;
export const ENROLL_SSH_USER = "dhd-enroll";
export const ENROLL_LISTENER_PORT = 3845;
export const LAB_ZEROTIER_FALLBACK = "10.241.72.0";
export const ENROLL_BODY_LIMIT = 16 * 1024;

export const enrollmentBodySchema = z
  .object({
    token: z.string().min(8).max(200),
    machineId: z.string().trim().min(1).max(80),
    hostname: z.string().trim().min(1).max(63),
    windowsUsername: z.string().trim().min(1).max(64),
    publicKey: z.string().trim().min(20).max(500),
    zerotierIp: z.string().trim().max(64).optional().default(""),
    tailscaleIp: z.string().trim().max(64).optional().default(""),
    lanIp: z.string().trim().max(64).optional().default(""),
    ipv6: z.string().trim().max(80).optional().default(""),
  })
  .strict();

export function parseEnrollmentBody(input: unknown): EnrollmentRequest {
  return enrollmentBodySchema.parse(input);
}

export interface EnrollmentRequest {
  token?: string;
  machineId?: string;
  hostname?: string;
  windowsUsername?: string;
  publicKey?: string;
  zerotierIp?: string;
  tailscaleIp?: string;
  lanIp?: string;
  ipv6?: string;
}

export interface EnrollmentResult {
  ok: true;
  hostId: string;
  reverseSshPort: number;
  updated: boolean;
  pendingApproval: boolean;
  agent: Record<string, unknown>;
  labClientPublicKey?: string;
}

const attempts = new Map<string, number[]>();
const RATE_WINDOW_MS = 10 * 60_000;
const RATE_LIMIT = 8;

export function hashEnrollmentToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export function mintEnrollmentToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

export function enrollmentTokenValid(settings: ConnectivitySettings, token: string, now = Date.now()): boolean {
  if (!token || settings.enrollmentRevoked || !settings.enrollmentTokenHash) return false;
  if (settings.enrollmentExpiresAt) {
    const expires = Date.parse(settings.enrollmentExpiresAt);
    if (Number.isFinite(expires) && now > expires) return false;
  }
  const hashed = hashEnrollmentToken(token);
  const left = Buffer.from(hashed, "hex");
  const right = Buffer.from(settings.enrollmentTokenHash, "hex");
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function noteEnrollmentAttempt(ip: string, now = Date.now()): boolean {
  const key = ip || "unknown";
  const recent = (attempts.get(key) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
  if (recent.length >= RATE_LIMIT) {
    attempts.set(key, recent);
    return false;
  }
  recent.push(now);
  attempts.set(key, recent);
  return true;
}

export function resetEnrollmentRateLimitForTest(): void {
  attempts.clear();
}

export async function ensureEnrollmentToken(store: ConnectivityStore, rotate = false): Promise<string> {
  const current = store.get();
  const expired = current.enrollmentExpiresAt ? Date.parse(current.enrollmentExpiresAt) < Date.now() : true;
  if (!rotate && current.enrollmentToken && current.enrollmentTokenHash && !current.enrollmentRevoked && !expired) {
    return current.enrollmentToken;
  }
  const token = mintEnrollmentToken();
  const days = current.enrollmentTokenDays || 7;
  await store.set({
    enrollmentToken: token,
    enrollmentTokenHash: hashEnrollmentToken(token),
    enrollmentExpiresAt: new Date(Date.now() + days * 86_400_000).toISOString(),
    enrollmentRevoked: false,
  });
  return token;
}

export function pickEnrollAddress(input: EnrollmentRequest): { address: string; mode: FriendHost["connectionMode"] } {
  const zt = (input.zerotierIp ?? "").trim();
  const ts = (input.tailscaleIp ?? "").trim();
  const lan = (input.lanIp ?? "").trim();
  const v6 = (input.ipv6 ?? "").trim().replace(/^\[/, "").replace(/\]$/, "");
  if (ZEROTIER_IP_RE.test(zt)) return { address: zt, mode: "zerotier" };
  if (isTailscaleIp(ts)) return { address: ts, mode: "tailscale" };
  if (isPrivateLanIp(lan)) return { address: lan, mode: "lan" };
  if (isIpv6Address(v6)) return { address: v6, mode: "ipv6" };
  throw Object.assign(new Error("Enrollment needs a ZeroTier, Tailscale, LAN, or IPv6 address"), { status: 400 });
}

function safeHostname(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+/, "").slice(0, 63);
  return cleaned || "PC";
}

function safeUsername(raw: string): string {
  const cleaned = raw.trim().slice(0, 64);
  return cleaned || "Administrator";
}

export async function logEnrollment(logPath: string, entry: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  await fs.appendFile(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, "utf8");
}

type EnrollOptions = {
  body: EnrollmentRequest;
  ip: string;
  hosts: HostStore;
  registry: Dc2Registry;
  connectivity: ConnectivityStore;
  bundleSettings: Dc2BundleSettings;
  logPath: string;
  authorizedKeysPath?: string;
  registryDir: string;
};

const enrollments = new WeakMap<HostStore, Promise<unknown>>();

export function enrollHost(opts: EnrollOptions): Promise<EnrollmentResult> {
  // A fallback request can arrive while the first request is still committing.
  const prior = enrollments.get(opts.hosts) ?? Promise.resolve();
  const enrollment = prior.then(() => enrollOnce(opts));
  enrollments.set(opts.hosts, enrollment.catch(() => undefined));
  return enrollment;
}

async function labClientIdentity(registryDir: string, existingKey?: string) {
  const publicKeyFor = (key: Buffer) => {
    const parsed = utils.parseKey(key);
    if (parsed instanceof Error || Array.isArray(parsed) || !parsed.isPrivateKey()) {
      throw new Error("Lab SSH identity must be a readable, unencrypted private key");
    }
    return parsed.type + " " + parsed.getPublicSSH().toString("base64");
  };
  if (existingKey) {
    try {
      return { keyPath: existingKey, publicKey: publicKeyFor(await fs.readFile(existingKey)) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const keyPath = path.join(registryDir, "dc2-keys", "dhd-host-access-ed25519");
  await fs.mkdir(path.dirname(keyPath), { recursive: true });
  try {
    const { private: privateKey } = utils.generateKeyPairSync("ed25519");
    await fs.writeFile(keyPath, privateKey, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return { keyPath, publicKey: publicKeyFor(await fs.readFile(keyPath)) };
}

async function enrollOnce(opts: EnrollOptions): Promise<EnrollmentResult> {
  const settings = opts.connectivity.get();
  if (!noteEnrollmentAttempt(opts.ip)) {
    await logEnrollment(opts.logPath, { ok: false, reason: "rate-limited", ip: opts.ip });
    throw Object.assign(new Error("Too many enrollment attempts"), { status: 429 });
  }
  const body = parseEnrollmentBody(opts.body);
  opts = { ...opts, body };
  const token = String(body.token ?? "");
  if (!enrollmentTokenValid(settings, token)) {
    await logEnrollment(opts.logPath, { ok: false, reason: "token-rejected", ip: opts.ip, hostname: opts.body.hostname ?? "" });
    throw Object.assign(new Error("Enrollment token is missing, expired, or revoked"), { status: 401 });
  }
  const machineId = String(opts.body.machineId ?? "").trim();
  const publicKey = String(opts.body.publicKey ?? "").trim();
  if (!machineId || machineId.length > 80) {
    throw Object.assign(new Error("machineId is required"), { status: 400 });
  }
  if (!looksLikeOpenSshPublicKey(publicKey) || publicKey.includes("PRIVATE")) {
    throw Object.assign(new Error("publicKey must be an OpenSSH public key"), { status: 400 });
  }
  const hostname = safeHostname(String(opts.body.hostname ?? ""));
  const username = safeUsername(String(opts.body.windowsUsername ?? ""));
  const picked = pickEnrollAddress(opts.body);
  const existing = (await opts.hosts.findByMachineId(machineId)) ?? undefined;
  const identity = await labClientIdentity(opts.registryDir, existing?.sshKeyPath);
  const normalizedKey = publicKey.split(/\s+/).slice(0, 2).join(" ");
  if ((await opts.registry.list()).some((record) => record.hostId !== existing?.id && record.publicKeyOpenSsh === normalizedKey)) {
    throw Object.assign(new Error("This enrollment key is already registered to a different PC"), { status: 409 });
  }
  const pending = Boolean(settings.enrollmentRequireApproval) && !existing;
  let host: FriendHost;
  if (existing) {
    host = await opts.hosts.update(existing.id, {
      name: existing.name,
      hostname,
      zerotierIp: picked.address,
      sshUsername: username,
      sshPort: existing.sshPort,
      sshKeyPath: identity.keyPath,
      notes: existing.notes,
      connectionMode: picked.mode,
      machineId,
      lanExpiryDays: existing.lanExpiryDays,
      lastConnectedAt: existing.lastConnectedAt,
      routes: { lab: { host: picked.address, port: existing.sshPort }, grokbot: existing.routes.grokbot },
      routeOverride: existing.routeOverride,
      primaryRoute: existing.primaryRoute,
      autoFailover: existing.autoFailover,
      hidden: existing.hidden,
    });
  } else {
    const taken = new Set((await opts.hosts.list()).map((item) => item.name.toLowerCase()));
    let name = hostname;
    if (taken.has(name.toLowerCase())) name = `${hostname}-${machineId.slice(0, 6)}`;
    host = await opts.hosts.create({
      name,
      hostname,
      zerotierIp: picked.address,
      sshUsername: username,
      sshPort: 22,
      sshKeyPath: identity.keyPath,
      notes: "Enrolled by the DHD Connectivity Agent installer",
      connectionMode: picked.mode,
      machineId,
      hidden: pending,
      routes: { lab: { host: picked.address, port: 22 }, grokbot: null },
      routeOverride: "inherit",
      primaryRoute: "lab",
      autoFailover: true,
    });
  }
  const previous = await opts.registry.get(host.id);
  const record = await opts.registry.enrollPublicKey({
    hostId: host.id,
    hostname,
    publicKeyOpenSsh: normalizedKey,
    machineId,
    enrollmentPending: pending || Boolean(previous?.enrollmentPending && settings.enrollmentRequireApproval),
    lanIp: String(opts.body.lanIp ?? "").trim(),
    tailscaleIp: String(opts.body.tailscaleIp ?? "").trim(),
    zerotierIp: String(opts.body.zerotierIp ?? "").trim(),
  });
  if (previous && previous.publicKeyOpenSsh !== record.publicKeyOpenSsh) {
    await removeAuthorizedKeyLine(opts.authorizedKeysPath ?? LAB_AUTHORIZED_KEYS, previous.publicKeyOpenSsh);
  }
  const line = opts.registry.authorizedKeyLineFor(record);
  await appendAuthorizedKeyLine(opts.authorizedKeysPath ?? LAB_AUTHORIZED_KEYS, line);
  const authorizedKeys = await opts.registry.authorizedKeysFile();
  await fs.mkdir(opts.registryDir, { recursive: true });
  await fs.writeFile(path.join(opts.registryDir, "dc2-authorized_keys"), authorizedKeys, { encoding: "utf8", mode: 0o600 });
  const agent = JSON.parse(companionConfigJson(host, record, opts.bundleSettings)) as Record<string, unknown>;
  await logEnrollment(opts.logPath, {
    ok: true,
    ip: opts.ip,
    hostId: host.id,
    hostname,
    machineId,
    updated: Boolean(existing),
    pendingApproval: record.enrollmentPending,
    reverseSshPort: record.reverseSshPort,
  });
  return {
    ok: true,
    hostId: host.id,
    reverseSshPort: record.reverseSshPort,
    updated: Boolean(existing),
    pendingApproval: Boolean(record.enrollmentPending),
    agent,
    labClientPublicKey: identity.publicKey,
  };
}
