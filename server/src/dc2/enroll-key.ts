import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Shared enrollment SSH identity. The private key is embedded only for the restricted dhd-enroll login. */
export async function ensureEnrollClientKey(keyPath: string): Promise<{ privateKey: string; publicKey: string }> {
  try {
    const privateKey = await fs.readFile(keyPath, "utf8");
    const publicKey = (await fs.readFile(`${keyPath}.pub`, "utf8")).trim();
    if (privateKey.includes("PRIVATE KEY") && publicKey.startsWith("ssh-")) return { privateKey, publicKey };
  } catch {
    // Generate below.
  }
  await fs.mkdir(path.dirname(keyPath), { recursive: true });
  await execFileAsync("ssh-keygen", ["-t", "ed25519", "-f", keyPath, "-N", "", "-C", "dhd-enroll", "-q"]);
  return {
    privateKey: await fs.readFile(keyPath, "utf8"),
    publicKey: (await fs.readFile(`${keyPath}.pub`, "utf8")).trim(),
  };
}
