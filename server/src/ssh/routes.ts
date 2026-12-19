import type { FriendHost, RouteEndpoint, Socks5Prefs, SshRouteId, SshRouteMode } from "../types.js";

export interface RouteAttempt {
  id: SshRouteId;
  endpoint: RouteEndpoint;
  socks5?: Socks5Prefs;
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

export function endpointFor(host: FriendHost, route: SshRouteId, socks5?: Socks5Prefs | null): RouteEndpoint | null {
  if (route === "lab") {
    return host.routes.lab ?? { host: host.zerotierIp, port: host.sshPort };
  }
  if (socks5?.enabled) {
    return { host: host.zerotierIp, port: host.sshPort };
  }
  return host.routes.grokbot;
}

export function planRoutes(host: FriendHost, globalRoute: SshRouteMode, socks5?: Socks5Prefs | null): RoutePlan {
  const mode = effectiveRouteMode(host, globalRoute);
  if (mode === "grokbot" || mode === "lab") {
    const attempts = attemptsFor(host, mode, socks5);
    if (attempts.length === 0) {
      throw Object.assign(new Error(`${routeLabel(mode)} route is not configured for ${host.name}`), { status: 400 });
    }
    return { mode, attempts };
  }

  const primary = host.primaryRoute;
  const secondary: SshRouteId = primary === "lab" ? "grokbot" : "lab";
  const attempts: RouteAttempt[] = [];
  attempts.push(...attemptsFor(host, primary, socks5));
  if (host.autoFailover) {
    attempts.push(...attemptsFor(host, secondary, socks5));
  }
  if (attempts.length === 0) {
    attempts.push({
      id: "lab",
      endpoint: { host: host.zerotierIp, port: host.sshPort },
    });
  }
  return { mode, attempts };
}

function attemptsFor(host: FriendHost, route: SshRouteId, socks5?: Socks5Prefs | null): RouteAttempt[] {
  if (route === "lab") {
    const endpoint = endpointFor(host, "lab", socks5);
    return endpoint ? [{ id: "lab", endpoint }] : [];
  }

  const attempts: RouteAttempt[] = [];
  if (socks5?.enabled) {
    attempts.push({
      id: "grokbot",
      endpoint: { host: host.zerotierIp, port: host.sshPort },
      socks5: { enabled: true, host: socks5.host, port: socks5.port },
    });
  }
  if (host.routes.grokbot) {
    attempts.push({ id: "grokbot", endpoint: host.routes.grokbot });
  }
  return attempts;
}
