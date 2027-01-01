import fs from "node:fs/promises";
import path from "node:path";
import type { FriendHost } from "../types.js";
import type { Dc2HostRecord } from "./registry.js";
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
      labHostKey: settings.labHostKey,
      privateKeyPem: record.privateKeyPem,
      reverseSshPort: record.reverseSshPort,
      reverseWebrtcPort: record.reverseWebrtcPort,
      reverseVncPort: record.reverseVncPort,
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
  exePath: string;
  installBatPath: string;
  uninstallBatPath: string;
}): Promise<{ filename: string; zip: Buffer }> {
  if (!opts.settings.labHostKey.trim()) {
    throw Object.assign(new Error("Lab SSH host key pin is not configured. Set it in Settings before generating a DC2 installer."), {
      status: 400,
    });
  }
  let exe: Buffer;
  try {
    exe = await fs.readFile(opts.exePath);
  } catch {
    throw Object.assign(new Error("DC2 companion binary is missing. Build tools/dc2/dhd-dc2.exe first."), { status: 400 });
  }
  const installBat = await fs.readFile(opts.installBatPath);
  const uninstallBat = await fs.readFile(opts.uninstallBatPath);
  const readme = Buffer.from(installerReadme(opts.host, opts.record, opts.settings), "utf8");
  const zip = buildZip([
    { name: "dhd-dc2.exe", data: exe },
    { name: "dc2.json", data: Buffer.from(companionConfigJson(opts.host, opts.record, opts.settings), "utf8") },
    { name: "Install-DarkHelpDesk-Companion-DC2.bat", data: installBat },
    { name: "Uninstall-DarkHelpDesk-Companion-DC2.bat", data: uninstallBat },
    { name: "README.txt", data: readme },
  ]);
  const safeHost = opts.host.hostname.replace(/[^A-Za-z0-9._-]/g, "-");
  return { filename: `DarkHelpDesk-Companion-DC2-${safeHost}.zip`, zip };
}

export async function buildUninstallBundle(opts: { exePath: string; uninstallBatPath: string; hostname: string }): Promise<{
  filename: string;
  zip: Buffer;
}> {
  const uninstallBat = await fs.readFile(opts.uninstallBatPath);
  const entries = [{ name: "Uninstall-DarkHelpDesk-Companion-DC2.bat", data: uninstallBat }];
  try {
    entries.unshift({ name: "dhd-dc2.exe", data: await fs.readFile(opts.exePath) });
  } catch {
    // The bat can still remove the service if the installed exe is present.
  }
  const safeHost = opts.hostname.replace(/[^A-Za-z0-9._-]/g, "-");
  return { filename: `DarkHelpDesk-Companion-DC2-Uninstall-${safeHost}.zip`, zip: buildZip(entries) };
}

function installerReadme(host: FriendHost, record: Dc2HostRecord, settings: Dc2BundleSettings): string {
  return [
    "DarkHelpDesk Companion (DC2)",
    "",
    `PC: ${host.name} (${host.hostname})`,
    `Lab DDNS: ${settings.ddnsHost}:${settings.ddnsPort}`,
    `Reverse SSH port on Lab: 127.0.0.1:${record.reverseSshPort}`,
    "",
    "Double-click Install-DarkHelpDesk-Companion-DC2.bat as Administrator.",
    "A confirmation dialog appears first. After you accept, the installer copies files to",
    "C:\\Program Files\\DarkHelpDesk Companion DC2, creates the visible service DHDCompanionDC2,",
    "and registers the watchdog task DarkHelpDesk Companion DC2 Watchdog.",
    "",
    "Uninstall with Uninstall-DarkHelpDesk-Companion-DC2.bat.",
    "Logs: %TEMP%\\DarkHelpDesk-DC2\\dc2.log",
    "",
  ].join("\r\n");
}

export function dc2ToolsReadme(): string {
  return "Lab loads tools/dc2/dhd-dc2.exe. DarkHelpDesk never commits the binary.\n";
}

export function resolveDc2Paths(root: string, toolsDir: string) {
  return {
    exePath: path.join(toolsDir, "dhd-dc2.exe"),
    installBatPath: path.join(root, "scripts", "Install-DarkHelpDesk-Companion-DC2.bat"),
    uninstallBatPath: path.join(root, "scripts", "Uninstall-DarkHelpDesk-Companion-DC2.bat"),
  };
}
