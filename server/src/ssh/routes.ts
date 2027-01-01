import type { FriendHost, RouteEndpoint, Socks5Prefs, SshRouteId, SshRouteMode } from "../types.js";

export interface RouteAttempt {
  id: SshRouteId;
  endpoint: RouteEndpoint;
  socks5?: Socks5Prefs;
  via?: "lan" | "tailscale" | "zerotier" | "ipv6-tunnel" | "ipv4-tunnel";
}

export interface RoutePlan {
  mode: SshRouteMode;
  attempts: RouteAttempt[];
}

export function routeLabel(_route?: SshRouteId): string {
  return "Lab";
}

export function pathLabel(socks5Enabled: boolean): string {
  return socks5Enabled ? "SOCKS5" : "Direct";
}

export function attemptLabel(attempt: RouteAttempt): string {
  if (attempt.via === "ipv6-tunnel") return "IPv6 tunnel";
  if (attempt.via === "ipv4-tunnel") return "IPv4 tunnel";
  if (attempt.via === "lan") return "LAN";
  if (attempt.via === "tailscale") return "Tailscale";
  if (attempt.socks5?.enabled) return "SOCKS5";
  if (attempt.endpoint.host === "127.0.0.1" || attempt.endpoint.host === "localhost") {
    return "Direct";
  }
  if (attempt.via === "zerotier") return "ZeroTier";
  return pathLabel(Boolean(attempt.socks5?.enabled));
}

export function effectiveRouteMode(_host: FriendHost, _globalRoute: SshRouteMode): SshRouteMode {
  return "lab";
}

export function endpointFor(host: FriendHost, _route?: SshRouteId, socks5?: Socks5Prefs | null): RouteEndpoint | null {
  if (socks5?.enabled) {
    return { host: host.zerotierIp, port: host.sshPort };
  }
  return host.routes.lab ?? { host: host.zerotierIp, port: host.sshPort };
}

export function planRoutes(host: FriendHost, _globalRoute?: SshRouteMode, socks5?: Socks5Prefs | null): RoutePlan {
  const endpoint = endpointFor(host, "lab", socks5);
  if (!endpoint) {
    throw Object.assign(new Error(`SSH endpoint is not configured for ${host.name}`), { status: 400 });
  }
  return {
    mode: "lab",
    attempts: [
      {
        id: "lab",
        endpoint,
        socks5: socks5?.enabled ? { enabled: true, host: socks5.host, port: socks5.port } : undefined,
      },
    ],
  };
}
