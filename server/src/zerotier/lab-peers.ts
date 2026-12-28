import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const WINDOWS_CLI = [
  "C:\\Program Files (x86)\\ZeroTier\\One\\zerotier-cli.bat",
  "C:\\Program Files\\ZeroTier\\One\\zerotier-cli.bat",
];
const WINDOWS_EXE = [
  "C:\\Program Files (x86)\\ZeroTier\\One\\zerotier-one_x64.exe",
  "C:\\Program Files\\ZeroTier\\One\\zerotier-one_x64.exe",
];

export function nodeIdFromZeroTierMac(mac: string): string | null {
  const hex = mac.replace(/[^0-9a-f]/gi, "").toLowerCase();
  if (hex.length !== 12) return null;
  return hex.slice(2);
}

export function parseNeighborMac(raw: string, ip: string): string | null {
  const escaped = ip.replace(/\./g, "\\.");
  const match = raw.match(new RegExp(`${escaped}\\s+([0-9a-f]{2}(?:[:-][0-9a-f]{2}){5})`, "i"));
  return match?.[1] ?? null;
}

async function runCommand(file: string, args: string[], timeoutMs = 4000): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 512_000,
    });
    return `${stdout}\n${stderr}`.trim();
  } catch {
    return null;
  }
}

export async function readLabZeroTierPeers(): Promise<string | null> {
  if (process.platform === "win32") {
    for (const cli of WINDOWS_CLI) {
      const output = await runCommand(cli, ["peers"]);
      if (output) return output;
    }
    for (const exe of WINDOWS_EXE) {
      const output = await runCommand(exe, ["-q", "peers"]);
      if (output) return output;
    }
  }
  return (await runCommand("zerotier-cli", ["peers"])) ?? (await runCommand("zerotier-cli", ["listpeers"]));
}

async function lookupPeerNodeId(ip: string): Promise<string | null> {
  const neighbor =
    process.platform === "win32"
      ? await runCommand("arp", ["-a", ip])
      : (await runCommand("ip", ["neigh", "show", ip])) ?? (await runCommand("arp", ["-n", ip]));
  if (!neighbor) return null;
  const mac = parseNeighborMac(neighbor, ip);
  return mac ? nodeIdFromZeroTierMac(mac) : null;
}

export async function readLabZeroTierPathRaw(targetIp: string): Promise<{ peers: string | null; nodeId: string | null }> {
  const peers = await readLabZeroTierPeers();
  if (!peers) return { peers: null, nodeId: null };
  return { peers, nodeId: await lookupPeerNodeId(targetIp) };
}
