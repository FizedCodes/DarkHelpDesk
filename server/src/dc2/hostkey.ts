import fs from "node:fs/promises";

const CANDIDATES = [
  "/etc/ssh/ssh_host_ed25519_key.pub",
  "C:\\ProgramData\\ssh\\ssh_host_ed25519_key.pub",
  "/etc/ssh/ssh_host_ecdsa_key.pub",
  "C:\\ProgramData\\ssh\\ssh_host_ecdsa_key.pub",
];

export async function readLabHostPublicKey(explicit?: string): Promise<string> {
  if (explicit?.trim()) return explicit.trim();
  for (const candidate of CANDIDATES) {
    try {
      const raw = (await fs.readFile(candidate, "utf8")).trim();
      if (raw) return raw.split(/\r?\n/)[0] ?? raw;
    } catch {
      // Try the next well-known OpenSSH host key path.
    }
  }
  return "";
}
