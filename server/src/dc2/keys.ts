import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface Dc2KeyPair {
  privateKeyPem: string;
  publicKeyOpenSsh: string;
}

export async function generateDc2KeyPair(comment: string): Promise<Dc2KeyPair> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dhd-dc2-key-"));
  const keyPath = path.join(dir, "dc2_ed25519");
  try {
    await execFileAsync("ssh-keygen", ["-t", "ed25519", "-f", keyPath, "-N", "", "-C", comment, "-q"]);
    const privateKeyPem = await fs.readFile(keyPath, "utf8");
    const publicKeyOpenSsh = (await fs.readFile(`${keyPath}.pub`, "utf8")).trim();
    return { privateKeyPem, publicKeyOpenSsh };
  } catch {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    return {
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      publicKeyOpenSsh: `${openSshPublicKey(publicKey)} ${comment}`.trim(),
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export function openSshPublicKey(publicKey: crypto.KeyObject): string {
  const spki = publicKey.export({ type: "spki", format: "der" });
  const raw = Buffer.isBuffer(spki) ? spki : Buffer.from(spki);
  if (raw.length < 32) {
    throw new Error("Unable to export Ed25519 public key");
  }
  const keyBytes = raw.subarray(raw.length - 32);
  const type = Buffer.from("ssh-ed25519");
  const blob = Buffer.concat([u32(type.length), type, u32(keyBytes.length), keyBytes]);
  return `ssh-ed25519 ${blob.toString("base64")}`;
}

export function fingerprintSha256(openSshPublic: string): string {
  const parts = openSshPublic.trim().split(/\s+/);
  const typeIndex = parts.findIndex((part) => /^(ssh-|ecdsa-|sk-ssh-|sk-ecdsa-)/.test(part));
  const blob = Buffer.from(typeIndex >= 0 ? (parts[typeIndex + 1] ?? "") : "", "base64");
  return `SHA256:${crypto.createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

export function looksLikeOpenSshPublicKey(value: string): boolean {
  return /^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) [A-Za-z0-9+/=]+/.test(value.trim());
}

function u32(n: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(n, 0);
  return buf;
}

export function authorizedKeyLine(opts: {
  publicKeyOpenSsh: string;
  reverseSshPort: number;
  ipv4ReverseSshPort?: number;
  comment?: string;
}): string {
  const key = opts.publicKeyOpenSsh.trim().split(/\s+/).slice(0, 2).join(" ");
  const ports = [opts.reverseSshPort];
  if (opts.ipv4ReverseSshPort && opts.ipv4ReverseSshPort !== opts.reverseSshPort) ports.push(opts.ipv4ReverseSshPort);
  const permits = ports.map((port) => `permitlisten="127.0.0.1:${port}"`).join(",");
  const line = `restrict,port-forwarding,${permits} ${key}`;
  return opts.comment ? `${line} ${opts.comment}` : line;
}

export { ED25519_SPKI_PREFIX };
