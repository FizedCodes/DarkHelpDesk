import type { FriendHost, RouteEndpoint, Socks5Prefs, SshRouteId, SshRouteMode } from "../types.js";

export interface RouteAttempt {
  id: SshRouteId;
  endpoint: RouteEndpoint;
  socks5?: Socks5Prefs;
  via?: "ddns-fallback";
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
  if (attempt.via === "ddns-fallback") return "DDNS fallback";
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
