export type Ipv6TunnelState = "up" | "down" | "unavailable";
export type SessionPath = "mesh" | "ipv6" | "none";

export interface RouteSnapshot {
  meshUp: boolean;
  ipv6Tunnel: Ipv6TunnelState;
  sessionPath: SessionPath;
  livePaths: number;
  wantIpv6Tunnel: boolean;
}

/** Mesh and the IPv6 reverse tunnel stay live in parallel. Cap is two paths. */
export function decideRoutes(meshUp: boolean, ipv6Tunnel: Ipv6TunnelState): RouteSnapshot {
  let livePaths = 0;
  if (meshUp) livePaths += 1;
  if (ipv6Tunnel === "up") livePaths += 1;
  if (livePaths > 2) livePaths = 2;
  let sessionPath: SessionPath = "none";
  if (meshUp) sessionPath = "mesh";
  else if (ipv6Tunnel === "up") sessionPath = "ipv6";
  return {
    meshUp,
    ipv6Tunnel,
    sessionPath,
    livePaths,
    wantIpv6Tunnel: ipv6Tunnel !== "unavailable",
  };
}

export function classifyIpv6(reachable: boolean, noIpv6: boolean): Ipv6TunnelState {
  if (reachable) return "up";
  if (noIpv6) return "unavailable";
  return "down";
}
