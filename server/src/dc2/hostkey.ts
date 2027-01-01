import fs from "node:fs/promises";
import { fingerprintSha256 } from "./keys.js";
import { LAB_HOST_KEY_PINS } from "./watch.js";

const CANDIDATES = [
  "/etc/ssh/ssh_host_ed25519_key.pub",
  "C:\\ProgramData\\ssh\\ssh_host_ed25519_key.pub",
  "/etc/ssh/ssh_host_ecdsa_key.pub",
  "C:\\ProgramData\\ssh\\ssh_host_ecdsa_key.pub",
];

export async function readLabHostPublicKey(explicit?: string): Promise<string> {
  const keys = await readLabHostPublicKeys(explicit);
  return keys[0] ?? "";
}

export async function readLabHostPublicKeys(explicit?: string): Promise<string[]> {
  const found: string[] = [];
  if (explicit?.trim()) {
    for (const line of explicit.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) found.push(trimmed.split(/\s+/).slice(0, 2).join(" "));
    }
  }
  for (const candidate of CANDIDATES) {
    try {
      const raw = (await fs.readFile(candidate, "utf8")).trim();
      const line = raw.split(/\r?\n/)[0] ?? raw;
      if (line && !found.includes(line.split(/\s+/).slice(0, 2).join(" "))) {
        found.push(line.split(/\s+/).slice(0, 2).join(" "));
      }
    } catch {
      // Try the next well-known OpenSSH host key path.
    }
  }
  return found;
}

export function hostKeyMatchesPins(openSshPublic: string): boolean {
  try {
    return (LAB_HOST_KEY_PINS as readonly string[]).includes(fingerprintSha256(openSshPublic));
  } catch {
    return false;
  }
}
