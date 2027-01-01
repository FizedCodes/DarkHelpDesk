import fs from "node:fs/promises";
import path from "node:path";
import type { FriendHost } from "../types.js";
import type { Dc2HostRecord } from "./registry.js";
import { knownHostsLine } from "./watch.js";
import { buildZip } from "./zip.js";

export interface Dc2BundleSettings {
  ddnsHost: string;
  ddnsPort: number;
  sshUser: string;
  labHostKey: string;
  labTailscaleHost: string;
  labZeroTierIp: string;
  labProbePort: number;
}

export function companionConfigJson(host: FriendHost, record: Dc2HostRecord, settings: Dc2BundleSettings): string {
  return `${JSON.stringify(
    {
      hostId: host.id,
      hostName: host.name,
      hostname: host.hostname,
      labTailscaleHost: settings.labTailscaleHost,
      labZeroTierIp: settings.labZeroTierIp,
      labProbePort: settings.labProbePort,
      ddnsHost: settings.ddnsHost,
      ddnsPort: settings.ddnsPort,
      sshUser: settings.sshUser,
      reverseSshPort: record.reverseSshPort,
      friendSshPort: host.sshPort,
      healthIntervalSec: 120,
      provisionToken: record.provisionToken,
    },
    null,
    2,
  )}\n`;
}

export async function buildInstallerBundle(opts: {
  host: FriendHost;
  record: Dc2HostRecord;
  settings: Dc2BundleSettings;
  scriptsDir: string;
}): Promise<{ filename: string; zip: Buffer }> {
  if (!opts.settings.labHostKey.trim()) {
    throw Object.assign(new Error("Lab SSH host key pin is not configured. Set it in Settings before generating a DC2 installer."), {
      status: 400,
    });
  }
  const files = [
    "Install-DarkHelpDesk-Companion-DC2.bat",
    "Uninstall-DarkHelpDesk-Companion-DC2.bat",
    "DarkTech-Support-Setup-DC2.bat",
    "Setup-Target-PC.bat",
    "Setup-Target-PC.ps1",
    path.join("dc2", "DC2-Install.ps1"),
    path.join("dc2", "DC2-Uninstall.ps1"),
    path.join("dc2", "DC2-Watch.ps1"),
    path.join("dc2", "DC2-WatchCore.ps1"),
  ];
  const entries = [];
  for (const rel of files) {
    const data = await fs.readFile(path.join(opts.scriptsDir, rel));
    const name = rel.startsWith(`dc2${path.sep}`) || rel.startsWith("dc2/") ? path.basename(rel) : rel;
    entries.push({ name, data });
  }
  entries.push(
    { name: "dc2.json", data: Buffer.from(companionConfigJson(opts.host, opts.record, opts.settings), "utf8") },
    { name: "dc2_ed25519", data: Buffer.from(opts.record.privateKeyPem, "utf8") },
    { name: "dc2_ed25519.pub", data: Buffer.from(`${opts.record.publicKeyOpenSsh}\n`, "utf8") },
    {
      name: "known_hosts",
      data: Buffer.from(`${knownHostsLine(opts.settings.ddnsHost, opts.settings.ddnsPort, opts.settings.labHostKey)}\n`, "utf8"),
    },
    { name: "README.txt", data: Buffer.from(installerReadme(opts.host, opts.record, opts.settings), "utf8") },
  );
  const zip = buildZip(entries);
  const safeHost = opts.host.hostname.replace(/[^A-Za-z0-9._-]/g, "-");
  return { filename: `DarkHelpDesk-Companion-DC2-${safeHost}.zip`, zip };
}

export async function buildUninstallBundle(opts: { scriptsDir: string; hostname: string }): Promise<{
  filename: string;
  zip: Buffer;
}> {
  const zip = buildZip([
    { name: "Uninstall-DarkHelpDesk-Companion-DC2.bat", data: await fs.readFile(path.join(opts.scriptsDir, "Uninstall-DarkHelpDesk-Companion-DC2.bat")) },
    { name: "DC2-Uninstall.ps1", data: await fs.readFile(path.join(opts.scriptsDir, "dc2", "DC2-Uninstall.ps1")) },
  ]);
  const safeHost = opts.hostname.replace(/[^A-Za-z0-9._-]/g, "-");
  return { filename: `DarkHelpDesk-Companion-DC2-Uninstall-${safeHost}.zip`, zip };
}

function installerReadme(host: FriendHost, record: Dc2HostRecord, settings: Dc2BundleSettings): string {
  return [
    "DarkHelpDesk Companion (DC2)",
    "",
    `PC: ${host.name} (${host.hostname})`,
    `Lab DDNS: ${settings.ddnsHost}:${settings.ddnsPort}`,
    `Reverse SSH port on Lab: 127.0.0.1:${record.reverseSshPort}`,
    "",
    "Double-click DarkTech-Support-Setup-DC2.bat or Install-DarkHelpDesk-Companion-DC2.bat as Administrator.",
    "A confirmation dialog appears first. After you accept, setup ensures OpenSSH, copies this host's key,",
    "and registers the visible Scheduled Task DarkHelpDesk Companion (DC2).",
    "",
    "Uninstall with Uninstall-DarkHelpDesk-Companion-DC2.bat.",
    "Logs: %TEMP%\\DarkHelpDesk-DC2\\dc2.log",
    "",
  ].join("\r\n");
}

export function resolveDc2Paths(root: string) {
  return {
    scriptsDir: path.join(root, "scripts"),
  };
}
