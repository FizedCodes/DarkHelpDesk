export const LAB_LAN_IP = "192.168.5.110";
export const LAB_LAN_PREFIX = "192.168.5.";
export const ZEROTIER_NETWORK_ID = "2873fd00f2a7b6d9";
export const LAB_IPV6_HOST = "2600:4040:7cd9:7100::110";
export const LAB_IPV6_PORT = 47822;

export interface DetectionInput {
  tailscaleInstalled: boolean;
  tailscaleJoined: boolean;
  zerotierInstalled: boolean;
  zerotierJoined: boolean;
  globalIpv6: boolean;
  labIpv6Reachable: boolean;
  labLanReachable: boolean;
  sameLanSubnet: boolean;
  tailscaleSecretPresent: boolean;
  zerotierTokenPresent: boolean;
  meshChoice?: "zerotier" | "tailscale" | null;
}

export type OnboardingBranch = "lan-full" | "ipv6-only" | "mesh-prompt" | "existing-mesh";

export interface OnboardingDecision {
  branch: OnboardingBranch;
  labOnLan: boolean;
  ipv6On: boolean;
  meshPresent: boolean;
  installTailscale: boolean;
  joinTailscale: boolean;
  installZeroTier: boolean;
  joinZeroTier: boolean;
  setupIpv6Tunnel: boolean;
  promptMeshChoice: boolean;
  skipped: string[];
  screen: string[];
}

export function ipv6On(input: Pick<DetectionInput, "globalIpv6" | "labIpv6Reachable">): boolean {
  return input.globalIpv6 && input.labIpv6Reachable;
}

export function labOnLan(input: Pick<DetectionInput, "labLanReachable" | "sameLanSubnet">): boolean {
  return input.labLanReachable || input.sameLanSubnet;
}

export function meshPresent(input: Pick<DetectionInput, "tailscaleInstalled" | "tailscaleJoined" | "zerotierInstalled" | "zerotierJoined">): boolean {
  return input.tailscaleInstalled || input.tailscaleJoined || input.zerotierInstalled || input.zerotierJoined;
}

/** Owner installer decision matrix. Detection order is mesh, then IPv6, then Lab LAN. */
export function decideOnboarding(input: DetectionInput): OnboardingDecision {
  const lan = labOnLan(input);
  const ipv6 = ipv6On(input);
  const mesh = meshPresent(input);
  const skipped: string[] = [];
  const screen: string[] = [
    "DHD Connectivity Agent",
    "Detecting Tailscale, ZeroTier, IPv6, and Lab LAN...",
  ];

  const wantTailscale = (join: boolean) => {
    if (!join) return { install: false, join: false };
    if (!input.tailscaleSecretPresent && !input.tailscaleJoined) {
      skipped.push("Skipped Tailscale: no one-time auth key is configured.");
      return { install: false, join: false };
    }
    return { install: !input.tailscaleInstalled, join: !input.tailscaleJoined };
  };
  const wantZeroTier = (join: boolean) => {
    if (!join) return { install: false, join: false };
    return { install: !input.zerotierInstalled, join: !input.zerotierJoined };
  };

  if (lan) {
    const ts = wantTailscale(true);
    const zt = wantZeroTier(true);
    if (!input.zerotierTokenPresent) skipped.push("ZeroTier pending approval");
    if (!ipv6) skipped.push("Skipped IPv6 reverse tunnel: IPv6 is off.");
    screen.push("Lab is on the LAN. Installing Tailscale and ZeroTier, and the IPv6 reverse tunnel if IPv6 works.");
    screen.push(...skipped);
    return {
      branch: "lan-full",
      labOnLan: true,
      ipv6On: ipv6,
      meshPresent: mesh,
      installTailscale: ts.install,
      joinTailscale: ts.join,
      installZeroTier: zt.install,
      joinZeroTier: zt.join,
      setupIpv6Tunnel: ipv6,
      promptMeshChoice: false,
      skipped,
      screen,
    };
  }

  if (ipv6) {
    screen.push("Lab is not on the LAN. IPv6 works. Setting up the IPv6 reverse SSH link only. Mesh can be added later from the dashboard.");
    return {
      branch: "ipv6-only",
      labOnLan: false,
      ipv6On: true,
      meshPresent: mesh,
      installTailscale: false,
      joinTailscale: false,
      installZeroTier: false,
      joinZeroTier: false,
      setupIpv6Tunnel: true,
      promptMeshChoice: false,
      skipped,
      screen,
    };
  }

  if (mesh) {
    screen.push("Lab is not on the LAN. Using the mesh already installed on this PC.");
    return {
      branch: "existing-mesh",
      labOnLan: false,
      ipv6On: false,
      meshPresent: true,
      installTailscale: false,
      joinTailscale: false,
      installZeroTier: false,
      joinZeroTier: false,
      setupIpv6Tunnel: false,
      promptMeshChoice: false,
      skipped,
      screen,
    };
  }

  screen.push("Lab is not on the LAN and IPv6 is off.");
  screen.push("[1] ZeroTier headless, joined to network 2873fd00f2a7b6d9");
  screen.push("[2] Tailscale, joined to the tailnet");
  screen.push("Choose 1 or 2:");
  const choice = input.meshChoice ?? null;
  const ts = wantTailscale(choice === "tailscale");
  const zt = wantZeroTier(choice === "zerotier");
  if (choice === "zerotier" && !input.zerotierTokenPresent) skipped.push("ZeroTier pending approval");
  screen.push(...skipped);
  return {
    branch: "mesh-prompt",
    labOnLan: false,
    ipv6On: false,
    meshPresent: false,
    installTailscale: ts.install,
    joinTailscale: ts.join,
    installZeroTier: zt.install,
    joinZeroTier: zt.join,
    setupIpv6Tunnel: false,
    promptMeshChoice: true,
    skipped,
    screen,
  };
}
