import fs from "node:fs/promises";
import path from "node:path";
import type { FriendHost } from "../types.js";
import type { Dc2HostRecord } from "./registry.js";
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
  enrollLanAddress?: string;
  enrollZeroTierAddress?: string;
  tailscaleAuthKey?: string;
  zerotierApiToken?: string;
  ddnsHost?: string;
  ddnsPort?: number;
  ddnsEnabled?: boolean;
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
      ipv4ReverseSshPort: record.ipv4ReverseSshPort ?? 0,
      hostSshPort: host.sshPort,
      labDdnsHost: settings.ddnsHost || "ho44746.glddns.com",
      labDdnsPort: settings.ddnsPort ?? 47822,
      ddnsEnabled: settings.ddnsEnabled === true,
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

export function installConfigJson(settings: Dc2BundleSettings & {
  enrollmentToken?: string;
  enrollSshPort?: number;
  enrollListenerPort?: number;
}): string {
  const tailscaleHost = settings.labTailscaleHost || "lab.mouse-rudd.ts.net";
  const zeroTierIp = settings.enrollZeroTierAddress || settings.labZeroTierIp || "10.241.72.0";
  const lanIp = settings.enrollLanAddress || LAB_LAN_IP;
  const enrollPort = settings.enrollListenerPort ?? 3845;
  return `${JSON.stringify(
    {
      labIpv6Host: settings.labIpv6Host,
      labIpv6Port: settings.labIpv6Port,
      labLanIp: lanIp,
      labTailscaleHost: tailscaleHost,
      labZeroTierIp: zeroTierIp,
      enrollListenerPort: enrollPort,
      enrollTailscaleUrl: `https://${tailscaleHost}/api/connectivity/enroll`,
      enrollLanUrl: `http://${lanIp}:${enrollPort}/api/connectivity/enroll`,
      enrollZeroTierUrl: `http://${zeroTierIp}:${enrollPort}/api/connectivity/enroll`,
      zerotierNetworkId: ZEROTIER_NETWORK_ID,
      tailscaleAuthKey: settings.tailscaleAuthKey ?? "",
      zerotierApiToken: settings.zerotierApiToken ?? "",
      enrollmentToken: settings.enrollmentToken ?? "",
      enrollSshPort: settings.enrollSshPort ?? settings.labIpv6Port ?? 47822,
      enrollSshUser: "dhd-enroll",
      sshUser: settings.sshUser,
    },
    null,
    2,
  )}\n`;
}

export async function buildInstallerBat(opts: {
  settings: Dc2BundleSettings & {
    enrollmentToken: string;
    enrollPrivateKey?: string;
    enrollSshPort?: number;
    enrollListenerPort?: number;
  };
  scriptsDir: string;
  toolsDir: string;
}): Promise<{ filename: string; bat: string }> {
  if (!opts.settings.labHostKey.trim() && !(opts.settings.labHostKeys ?? []).length) {
    throw Object.assign(new Error("Lab SSH host key pin is not configured. Set it in Settings before generating a Connectivity Agent installer."), {
      status: 400,
    });
  }
  if (!opts.settings.enrollmentToken.trim()) {
    throw Object.assign(new Error("Enrollment token is missing. Regenerate the installer."), { status: 400 });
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
  const extra = opts.settings.ddnsEnabled === true ? [{ host: opts.settings.ddnsHost || "ho44746.glddns.com", port: opts.settings.ddnsPort ?? 47822 }] : [];
  const known = knownHostsFile(opts.settings.labIpv6Host, opts.settings.labIpv6Port, hostKeys, extra);
  const entries = [
    { name: "Install-Agent.ps1", data: await fs.readFile(path.join(opts.scriptsDir, "connectivity", "Install-Agent.ps1")) },
    { name: "Uninstall-Agent.ps1", data: await fs.readFile(path.join(opts.scriptsDir, "connectivity", "Uninstall-Agent.ps1")) },
    { name: "dhd-connectivity-agent.exe", data: exe },
    { name: "install.json", data: Buffer.from(installConfigJson(opts.settings), "utf8") },
    { name: "known_hosts", data: Buffer.from(known, "utf8") },
  ];
  if (opts.settings.enrollPrivateKey?.includes("PRIVATE KEY")) {
    entries.push({ name: "enroll_ed25519", data: Buffer.from(opts.settings.enrollPrivateKey, "utf8") });
  }
  const bat = buildSelfContainedBat(entries);
  if (bat.includes("host_ed25519") && /BEGIN (?:OPENSSH |RSA |EC )?PRIVATE KEY/.test(bat) && !opts.settings.enrollPrivateKey) {
    throw new Error("Generic installer must not contain a host private key");
  }
  return {
    filename: "Install-DHD-Connectivity-Agent.bat",
    bat,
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

