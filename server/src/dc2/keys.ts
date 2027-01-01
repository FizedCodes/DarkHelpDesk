import crypto from "node:crypto";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface Dc2KeyPair {
  privateKeyPem: string;
  publicKeyOpenSsh: string;
}

export function generateDc2KeyPair(comment: string): Dc2KeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return {
    privateKeyPem,
    publicKeyOpenSsh: `${openSshPublicKey(publicKey)} ${comment}`.trim(),
  };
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
  const blob = Buffer.from(parts[1] ?? "", "base64");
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
  reverseWebrtcPort: number;
  reverseVncPort: number;
  comment: string;
}): string {
  const key = opts.publicKeyOpenSsh.trim().split(/\s+/).slice(0, 2).join(" ");
  const listens = [opts.reverseSshPort, opts.reverseWebrtcPort, opts.reverseVncPort]
    .filter((port) => Number.isInteger(port) && port > 0)
    .map((port) => `permitlisten="127.0.0.1:${port}"`)
    .join(",");
  return `restrict,port-forwarding,${listens},command="echo DarkHelpDesk DC2 reverse tunnel only" ${key} ${opts.comment}`;
}

export { ED25519_SPKI_PREFIX };
