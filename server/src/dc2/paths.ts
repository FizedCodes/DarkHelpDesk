import { isPrivateLanIp, isTailscaleIp } from "../lanDiscovery.js";
import { isIpv6Address, ZEROTIER_IP_RE } from "../hosts/schema.js";
import type { FriendHost } from "../types.js";

export type PathLeg = "lan" | "tailscale" | "zerotier" | "ipv6-tunnel" | "ipv4-tunnel";

export interface PathTarget {
  leg: PathLeg;
  host: string;
  port: number;
  label: string;
}

export interface PathRecord {
  reverseSshPort?: number | null;
  ipv4ReverseSshPort?: number | null;
  lanIp?: string;
  tailscaleIp?: string;
  zerotierIp?: string;
}

const LABELS: Record<PathLeg, string> = {
  lan: "LAN",
  tailscale: "Tailscale",
  zerotier: "ZeroTier",
  "ipv6-tunnel": "IPv6 tunnel",
  "ipv4-tunnel": "IPv4 tunnel",
};

/** Ordered live-path candidates: LAN, Tailscale, ZeroTier, IPv6 tunnel, IPv4 tunnel. */
export function orderedPathTargets(host: FriendHost, record?: PathRecord | null): PathTarget[] {
  const port = host.sshPort || 22;
  const seen = new Set<string>();
  const out: PathTarget[] = [];
  const add = (leg: PathLeg, address: string | undefined, targetPort: number) => {
    const hostName = (address ?? "").trim();
    if (!hostName) return;
    const key = `${hostName}:${targetPort}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ leg, host: hostName, port: targetPort, label: LABELS[leg] });
  };

  const lan = record?.lanIp || (host.connectionMode === "lan" ? host.zerotierIp : "");
  const tailscale = record?.tailscaleIp || (host.connectionMode === "tailscale" ? host.zerotierIp : "");
  const zerotier = record?.zerotierIp || (host.connectionMode === "zerotier" || !host.connectionMode ? host.zerotierIp : "");
  if (lan && isPrivateLanIp(lan)) add("lan", lan, port);
  if (tailscale && isTailscaleIp(tailscale)) add("tailscale", tailscale, port);
  if (zerotier && ZEROTIER_IP_RE.test(zerotier)) add("zerotier", zerotier, port);
  if (host.routes.lab?.host && (!record || host.connectionMode !== "ipv6" || !isIpv6Address(host.routes.lab.host))) {
    const labHost = host.routes.lab.host;
    const labPort = host.routes.lab.port || port;
    const labLeg: PathLeg = isPrivateLanIp(labHost)
      ? "lan"
      : isTailscaleIp(labHost)
        ? "tailscale"
        : ZEROTIER_IP_RE.test(labHost)
          ? "zerotier"
          : host.connectionMode === "ipv6"
            ? "ipv6-tunnel"
            : "zerotier";
    const key = `${labHost}:${labPort}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({
        leg: labLeg,
        host: labHost,
        port: labPort,
        label: labHost === "127.0.0.1" || labHost === "localhost" ? "Direct" : LABELS[labLeg],
      });
    }
  }
  if (record?.reverseSshPort) add("ipv6-tunnel", "127.0.0.1", record.reverseSshPort);
  if (record?.ipv4ReverseSshPort) add("ipv4-tunnel", "127.0.0.1", record.ipv4ReverseSshPort);
  return out;
}

export function nextHealthyPath(targets: PathTarget[], healthy: ReadonlySet<string>, currentKey?: string): PathTarget | null {
  const start = currentKey ? targets.findIndex((item) => pathKey(item) === currentKey) + 1 : 0;
  const ordered = start > 0 ? [...targets.slice(start), ...targets.slice(0, start)] : targets;
  return ordered.find((item) => healthy.has(pathKey(item)) && pathKey(item) !== currentKey) ?? ordered.find((item) => healthy.has(pathKey(item))) ?? null;
}

export function pathKey(target: PathTarget): string {
  return `${target.leg}:${target.host}:${target.port}`;
}
