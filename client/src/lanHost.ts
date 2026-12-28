import type { HostInput } from "./types";

export interface LanDevice {
  ip: string;
  mac: string | null;
  hostname: string | null;
  sshOpen: boolean;
  alreadyInFleet: boolean;
  existingHostId: string | null;
}

export interface SetupScriptPayload {
  filename: string;
  variant?: "interactive" | "headless";
  labLanIp: string;
  labZeroTierIp: string;
  zerotierNetworkId: string;
  publicKeySource: string;
  placeholder: boolean;
  script: string;
}

export interface OnboardInventory {
  hostname: string;
  username: string;
  lanIp: string | null;
  openSshInstalled: boolean;
  openSshRunning: boolean;
  zerotierInstalled: boolean;
  zerotierJoined: boolean;
  zerotierIp: string | null;
  tailscaleInstalled: boolean;
  tailscaleConnected: boolean;
  tailscaleIp: string | null;
  alreadyInFleet: boolean;
  existingHostId: string | null;
}

export function lanHostname(device: { hostname: string | null; ip: string }): string {
  const raw = device.hostname?.split(".")[0]?.replace(/[^A-Za-z0-9._-]/g, "") ?? "";
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(raw)) return raw;
  return `lan-${device.ip.replace(/\./g, "-")}`.slice(0, 63);
}

export function lanHostInput(device: LanDevice, sshUsername: string, sshKeyPath: string, now = new Date()): HostInput {
  const hostname = lanHostname(device);
  const friendly = device.hostname?.split(".")[0]?.trim() || `LAN ${device.ip}`;
  return {
    name: friendly.slice(0, 80),
    hostname,
    zerotierIp: device.ip,
    sshUsername: sshUsername.trim() || "Administrator",
    sshPort: 22,
    sshKeyPath: sshKeyPath.trim() || "C:\\Lab\\keys\\darktech_ed25519",
    notes: device.mac ? `LAN discovery ${device.mac}` : "LAN discovery",
    routes: { lab: { host: device.ip, port: 22 }, grokbot: null },
    routeOverride: "inherit",
    primaryRoute: "lab",
    autoFailover: true,
    hidden: false,
    connectionMode: "lan",
    lanExpiryDays: 30,
    lastConnectedAt: now.toISOString(),
  };
}
