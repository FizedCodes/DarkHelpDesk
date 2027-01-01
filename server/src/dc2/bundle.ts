import fs from "node:fs/promises";
import path from "node:path";
import type { FriendHost } from "../types.js";
import type { Dc2HostRecord } from "./registry.js";
import { authorizedKeyLine } from "./keys.js";
import { knownHostsFile, LAB_HOST_KEY_PINS } from "./watch.js";
import { buildSelfContainedBat } from "./bat.js";
import { buildZip } from "./zip.js";
import { LAB_LAN_IP, ZEROTIER_NETWORK_ID } from "./detect.js";

export interface Dc2BundleSettings {
  labIpv6Host: string;
  labIpv6Port: number;
  sshUser: string;
  labHostKey: string;
  labHostKeys?: string[];
  labTailscaleHost: string;
  labZeroTierIp: string;
  labProbePort: number;
  tailscaleAuthKey?: string;
  zerotierApiToken?: string;
}

export function companionConfigJson(host: FriendHost, record: Dc2HostRecord, settings: Dc2BundleSettings): string {
  return `${JSON.stringify(
    {
      hostId: host.id,
      hostName: host.name,
      hostname: host.hostname,
      labIpv6Host: settings.labIpv6Host,
      labIpv6Port: settings.labIpv6Port,
      sshUser: settings.sshUser,
      reverseSshPort: record.reverseSshPort,
      hostSshPort: host.sshPort,
      labTailscaleHost: settings.labTailscaleHost,
      labZeroTierIp: settings.labZeroTierIp,
      labProbePort: settings.labProbePort,
      healthIntervalSec: 30,
      hostKeyFingerprints: [...LAB_HOST_KEY_PINS],
      relay: { enabled: false, host: "", port: 0 },
    },
    null,
    2,
  )}\n`;
}

export function installConfigJson(settings: Dc2BundleSettings): string {
  return `${JSON.stringify(
    {
      labIpv6Host: settings.labIpv6Host,
      labIpv6Port: settings.labIpv6Port,
      labLanIp: LAB_LAN_IP,
      zerotierNetworkId: ZEROTIER_NETWORK_ID,
      tailscaleAuthKey: settings.tailscaleAuthKey ?? "",
      zerotierApiToken: settings.zerotierApiToken ?? "",
    },
    null,
    2,
  )}\n`;
}

export async function buildInstallerBat(opts: {
  host: FriendHost;
  record: Dc2HostRecord;
  settings: Dc2BundleSettings;
  scriptsDir: string;
  toolsDir: string;
}): Promise<{ filename: string; bat: string; authorizedKeyLine: string }> {
  if (!opts.settings.labHostKey.trim() && !(opts.settings.labHostKeys ?? []).length) {
    throw Object.assign(new Error("Lab SSH host key pin is not configured. Set it in Settings before generating a Connectivity Agent installer."), {
      status: 400,
    });
  }
  const exePath = path.join(opts.toolsDir, "dhd-connectivity-agent.exe");
  let exe: Buffer;
  try {
    exe = await fs.readFile(exePath);
  } catch {
    throw Object.assign(
      new Error("dhd-connectivity-agent.exe is missing. Run scripts/build-connectivity-agent.sh before generating an installer."),
      { status: 400 },
    );
  }
  const hostKeys = opts.settings.labHostKeys?.length ? opts.settings.labHostKeys : [opts.settings.labHostKey];
  const line = authorizedKeyLine({
    publicKeyOpenSsh: opts.record.publicKeyOpenSsh,
    reverseSshPort: opts.record.reverseSshPort,
    comment: `dhd-${opts.record.hostId}`,
  });
  const entries = [
    { name: "Install-Agent.ps1", data: await fs.readFile(path.join(opts.scriptsDir, "connectivity", "Install-Agent.ps1")) },
    { name: "Uninstall-Agent.ps1", data: await fs.readFile(path.join(opts.scriptsDir, "connectivity", "Uninstall-Agent.ps1")) },
    { name: "dhd-connectivity-agent.exe", data: exe },
    { name: "agent.json", data: Buffer.from(companionConfigJson(opts.host, opts.record, opts.settings), "utf8") },
    { name: "install.json", data: Buffer.from(installConfigJson(opts.settings), "utf8") },
    { name: "host_ed25519", data: Buffer.from(opts.record.privateKeyPem, "utf8") },
    { name: "host_ed25519.pub", data: Buffer.from(`${opts.record.publicKeyOpenSsh}\n`, "utf8") },
    { name: "known_hosts", data: Buffer.from(knownHostsFile(opts.settings.labIpv6Host, opts.settings.labIpv6Port, hostKeys), "utf8") },
  ];
  const bat = buildSelfContainedBat(entries);
  return {
    filename: "Install-DHD-Connectivity-Agent.bat",
    bat,
    authorizedKeyLine: line,
  };
}

export async function buildUninstallBundle(opts: { scriptsDir: string; hostname: string }): Promise<{
  filename: string;
  zip: Buffer;
}> {
  const zip = buildZip([
    {
      name: "Uninstall-DHD-Connectivity-Agent.bat",
      data: await fs.readFile(path.join(opts.scriptsDir, "Uninstall-DHD-Connectivity-Agent.bat")),
    },
    { name: "Uninstall-Agent.ps1", data: await fs.readFile(path.join(opts.scriptsDir, "connectivity", "Uninstall-Agent.ps1")) },
  ]);
  const safeHost = opts.hostname.replace(/[^A-Za-z0-9._-]/g, "-");
  return { filename: `DHD-Connectivity-Agent-Uninstall-${safeHost}.zip`, zip };
}

export function resolveDc2Paths(root: string) {
  return {
    scriptsDir: path.join(root, "scripts"),
    toolsDir: path.join(root, "tools", "connectivity"),
  };
}

