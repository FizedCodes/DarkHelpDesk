import net from "node:net";
import type { DashboardStore } from "../dashboard/store.js";
import { icmpPing, reachabilityProbe } from "../ssh/reachability.js";
import { socks5Connect } from "../ssh/socks.js";
import { attemptLabel, planRoutes, type RouteAttempt } from "../ssh/routes.js";
import { orderedPathTargets } from "../dc2/paths.js";
import type { FriendHost, HostPathKind, HostStatus, Socks5Prefs } from "../types.js";

export interface Dc2ProbeTarget {
  reverseSshPort: number;
  ipv4ReverseSshPort?: number;
  lanIp?: string;
  tailscaleIp?: string;
  zerotierIp?: string;
}

export function tcpProbe(host: string, port: number, timeoutMs: number): Promise<{ online: boolean; latencyMs: number | null; error: string | null }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.connect({ host, port });
    let settled = false;

    const finish = (online: boolean, error: string | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        online,
        latencyMs: online ? Date.now() - started : null,
        error,
      });
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true, null));
    socket.once("timeout", () => finish(false, "TCP probe timed out"));
    socket.on("error", (err) => finish(false, err.message));
  });
}

export async function sshBannerProbe(
  host: string,
  port: number,
  timeoutMs: number,
  socks5?: Socks5Prefs | null,
): Promise<{ online: boolean; latencyMs: number | null; error: string | null }> {
  const started = Date.now();
  let socket: net.Socket | undefined;
  try {
    socket = socks5?.enabled
      ? await socks5Connect({ host: socks5.host, port: socks5.port }, { host, port }, timeoutMs)
      : await connectTcp(host, port, timeoutMs);
    // Report TCP/SOCKS connect RTT, not the later SSH banner wait.
    const latencyMs = Date.now() - started;
    const banner = await readSshBanner(socket, timeoutMs);
    if (!banner.startsWith("SSH-2.0-")) {
      return { online: false, latencyMs: null, error: "No SSH-2.0 banner" };
    }
    return { online: true, latencyMs, error: null };
  } catch (err) {
    return { online: false, latencyMs: null, error: err instanceof Error ? err.message : String(err) };
  } finally {
    socket?.destroy();
  }
}

async function probeSocksAfterIcmp(
  host: string,
  port: number,
  timeoutMs: number,
  socks5: Socks5Prefs,
  ping: typeof icmpPing = icmpPing,
): Promise<{ online: boolean; latencyMs: number | null; error: string | null }> {
  const icmp = await ping(host, Math.max(timeoutMs, 1500));
  if (icmp.online) return icmp;
  return sshBannerProbe(host, port, timeoutMs, socks5);
}

function connectTcp(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("TCP probe timed out"));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    });
  });
}

function readSshBanner(socket: net.Socket, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("SSH banner timed out"));
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("\n") || buffer.length >= 8) {
        cleanup();
        resolve(buffer.trim());
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Connection closed before SSH banner"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

/** Consecutive failed probes required before a previously online host is marked offline. */
export const PROBE_OFFLINE_STREAK = 3;

export class ProbeService {
  private readonly statuses = new Map<string, HostStatus>();
  private readonly failStreak = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly timeoutMs: number,
    private readonly intervalMs: number,
    private readonly listHosts: () => Promise<FriendHost[]>,
    private readonly dashboard: DashboardStore,
    private liveSsh: ((hostId: string) => boolean) | null = null,
    private ping: typeof icmpPing = icmpPing,
    private dc2Lookup: ((hostId: string) => Promise<Dc2ProbeTarget | null>) | null = null,
  ) {}

  setDc2Lookup(lookup: (hostId: string) => Promise<Dc2ProbeTarget | null>): void {
    this.dc2Lookup = lookup;
  }

  setLiveSshCheck(check: (hostId: string) => boolean): void {
    this.liveSsh = check;
  }

  /**
   * Record a successful SSH session without waiting for the next banner probe.
   * Remote Desktop failures must never call a setter that marks the host offline.
   */
  noteActivePath(hostId: string, label: string, pathKind: HostPathKind): void {
    const previous = this.getStatus(hostId);
    const now = new Date().toISOString();
    this.failStreak.set(hostId, 0);
    this.statuses.set(hostId, {
      ...previous,
      hostId,
      online: true,
      lastSeen: now,
      lastChecked: now,
      error: null,
      activeRoute: "lab",
      activeRouteLabel: label,
      routeMode: "lab",
      pathKind,
    });
  }

  noteReachable(hostId: string, latencyMs: number | null = null): void {
    const previous = this.getStatus(hostId);
    const now = new Date().toISOString();
    this.failStreak.set(hostId, 0);
    this.statuses.set(hostId, {
      hostId,
      online: true,
      lastSeen: now,
      lastChecked: now,
      latencyMs: latencyMs ?? previous.latencyMs,
      error: null,
      activeRoute: previous.activeRoute ?? "lab",
      activeRouteLabel: previous.activeRouteLabel ?? "Direct",
      routeMode: "lab",
      locked: previous.locked ?? null,
      lockStateChangedAt: previous.lockStateChangedAt,
      pathKind: previous.pathKind ?? "mesh",
    });
  }

  /**
   * Record a lock/unlock observation from an existing device query.
   * Does not open SSH or send extra probes.
   */
  noteLockState(hostId: string, locked: boolean | null): void {
    if (locked !== true && locked !== false) return;
    const previous = this.getStatus(hostId);
    const changed = previous.locked !== locked || !previous.lockStateChangedAt;
    this.statuses.set(hostId, {
      ...previous,
      locked,
      lockStateChangedAt: changed ? new Date().toISOString() : previous.lockStateChangedAt,
    });
  }

  getStatus(hostId: string): HostStatus {
    return (
      this.statuses.get(hostId) ?? {
        hostId,
        online: false,
        lastSeen: null,
        lastChecked: null,
        latencyMs: null,
        error: null,
        activeRoute: null,
        activeRouteLabel: null,
        routeMode: "lab",
        locked: null,
        pathKind: null,
      }
    );
  }

  listStatuses(): HostStatus[] {
    return [...this.statuses.values()];
  }

  private keepLock(previous: HostStatus, status: HostStatus): HostStatus {
    return {
      ...status,
      locked: previous.locked ?? status.locked ?? null,
      lockStateChangedAt: previous.lockStateChangedAt ?? status.lockStateChangedAt,
    };
  }

  async probeHost(host: FriendHost): Promise<HostStatus> {
    const recorded = this.statuses.get(host.id);
    const previous = recorded ?? this.getStatus(host.id);
    const now = new Date().toISOString();
    let plan;
    try {
      plan = planRoutes(host, "lab", this.dashboard.getSocks5());
    } catch (err) {
      const status = this.keepLock(previous, {
        hostId: host.id,
        online: false,
        lastSeen: previous.lastSeen,
        lastChecked: now,
        latencyMs: null,
        error: err instanceof Error ? err.message : String(err),
        activeRoute: null,
        activeRouteLabel: null,
        routeMode: "lab",
        pathKind: null,
      });
      this.statuses.set(host.id, status);
      return status;
    }

    if (this.liveSsh?.(host.id)) {
      this.failStreak.set(host.id, 0);
      const status = this.keepLock(previous, {
        hostId: host.id,
        online: true,
        lastSeen: now,
        lastChecked: now,
        latencyMs: previous.latencyMs,
        error: null,
        activeRoute: previous.activeRoute ?? "lab",
        activeRouteLabel: previous.activeRouteLabel ?? "Direct",
        routeMode: "lab",
        pathKind: previous.pathKind ?? "mesh",
      });
      this.statuses.set(host.id, status);
      return status;
    }

    const errors: string[] = [];
    const dc2 = this.dc2Lookup ? await this.dc2Lookup(host.id) : null;
    const ordered = dc2 ? orderedPathTargets(host, dc2) : [];
    const socks5 = this.dashboard.getSocks5();
    const attempts: RouteAttempt[] = ordered.length
      ? ordered.map((item) => ({
          id: "lab" as const,
          endpoint: { host: item.host, port: item.port },
          via: item.leg,
          socks5: socks5.enabled && item.leg !== "ipv6-tunnel" && item.leg !== "ipv4-tunnel" ? socks5 : undefined,
        }))
      : plan.attempts;
    for (const attempt of attempts) {
      const tunnel = attempt.via === "ipv6-tunnel" || attempt.via === "ipv4-tunnel";
      const result = tunnel || dc2
        ? await sshBannerProbe(attempt.endpoint.host, attempt.endpoint.port, this.timeoutMs, attempt.socks5)
        : attempt.socks5?.enabled
          ? await probeSocksAfterIcmp(attempt.endpoint.host, attempt.endpoint.port, this.timeoutMs, attempt.socks5, this.ping)
          : await reachabilityProbe(attempt.endpoint.host, attempt.endpoint.port, this.timeoutMs, this.ping);
      // An SSH session or a newer probe may have updated status while this probe was pending.
      const current = this.statuses.get(host.id);
      if (current && current !== recorded) return current;
      if (result.online) {
        this.failStreak.set(host.id, 0);
        const pathKind: HostPathKind = attempt.via === "ipv6-tunnel" || attempt.via === "ipv4-tunnel" ? attempt.via : "mesh";
        const status = this.keepLock(previous, {
          hostId: host.id,
          online: true,
          lastSeen: now,
          lastChecked: now,
          latencyMs: result.latencyMs,
          error: null,
          activeRoute: attempt.id,
          activeRouteLabel: attemptLabel(attempt),
          routeMode: "lab",
          pathKind,
        });
        this.statuses.set(host.id, status);
        return status;
      }
      errors.push(`${attemptLabel(attempt)} ${attempt.endpoint.host}:${attempt.endpoint.port}: ${result.error ?? "unreachable"}`);
    }

    const streak = (this.failStreak.get(host.id) ?? 0) + 1;
    this.failStreak.set(host.id, streak);
    // A Remote Desktop/VNC stall can make a 2 s banner probe miss while SSH is
    // still usable. Keep a previously online host online until several probes fail.
    if (previous.online && streak < PROBE_OFFLINE_STREAK) {
      const status: HostStatus = {
        ...previous,
        lastChecked: now,
        error: errors.join("; ") || previous.error,
      };
      this.statuses.set(host.id, status);
      return status;
    }

    const status = this.keepLock(previous, {
      hostId: host.id,
      online: false,
      lastSeen: previous.lastSeen,
      lastChecked: now,
      latencyMs: null,
      error: errors.join("; ") || "No SSH route reachable",
      activeRoute: null,
      activeRouteLabel: null,
      routeMode: "lab",
      pathKind: null,
    });
    this.statuses.set(host.id, status);
    return status;
  }

  async probeAll(): Promise<HostStatus[]> {
    const hosts = await this.listHosts();
    const known = new Set(hosts.map((host) => host.id));
    for (const id of this.statuses.keys()) {
      if (!known.has(id)) {
        this.statuses.delete(id);
        this.failStreak.delete(id);
      }
    }
    return Promise.all(hosts.map((host) => this.probeHost(host)));
  }

  start(): void {
    if (this.timer) return;
    const tick = async () => {
      if (this.running) return;
      this.running = true;
      try {
        await this.probeAll();
      } catch {
        // Keep the interval alive even if config is temporarily unreadable.
      } finally {
        this.running = false;
      }
    };
    void tick();
    this.timer = setInterval(() => void tick(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
