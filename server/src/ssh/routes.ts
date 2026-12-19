import type { FriendHost, RouteEndpoint, SshRouteId, SshRouteMode } from "../types.js";

export interface RouteAttempt {
  id: SshRouteId;
  endpoint: RouteEndpoint;
}

export interface RoutePlan {
  mode: SshRouteMode;
  attempts: RouteAttempt[];
}

export function routeLabel(route: SshRouteId): string {
  return route === "grokbot" ? "Grok Bot" : "Lab";
}

export function effectiveRouteMode(host: FriendHost, globalRoute: SshRouteMode): SshRouteMode {
  return host.routeOverride === "inherit" ? globalRoute : host.routeOverride;
}

export function endpointFor(host: FriendHost, route: SshRouteId): RouteEndpoint | null {
  if (route === "lab") {
    return host.routes.lab ?? { host: host.zerotierIp, port: host.sshPort };
  }
  return host.routes.grokbot;
}

export function planRoutes(host: FriendHost, globalRoute: SshRouteMode): RoutePlan {
  const mode = effectiveRouteMode(host, globalRoute);
  if (mode === "grokbot" || mode === "lab") {
    const endpoint = endpointFor(host, mode);
    if (!endpoint) {
      throw Object.assign(new Error(`${routeLabel(mode)} route is not configured for ${host.name}`), { status: 400 });
    }
    return { mode, attempts: [{ id: mode, endpoint }] };
  }

  const primary = host.primaryRoute;
  const secondary: SshRouteId = primary === "lab" ? "grokbot" : "lab";
  const attempts: RouteAttempt[] = [];
  const primaryEndpoint = endpointFor(host, primary);
  if (primaryEndpoint) attempts.push({ id: primary, endpoint: primaryEndpoint });
  if (host.autoFailover) {
    const secondaryEndpoint = endpointFor(host, secondary);
    if (secondaryEndpoint) attempts.push({ id: secondary, endpoint: secondaryEndpoint });
  }
  if (attempts.length === 0) {
    attempts.push({
      id: "lab",
      endpoint: { host: host.zerotierIp, port: host.sshPort },
    });
  }
  return { mode, attempts };
}
