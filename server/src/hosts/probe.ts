import net from "node:net";
import type { DashboardStore } from "../dashboard/store.js";
import { effectiveRouteMode, planRoutes, routeLabel } from "../ssh/routes.js";
import type { FriendHost, HostStatus, SshRouteMode } from "../types.js";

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

export class ProbeService {
  private readonly statuses = new Map<string, HostStatus>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly timeoutMs: number,
    private readonly intervalMs: number,
    private readonly listHosts: () => Promise<FriendHost[]>,
    private readonly dashboard: DashboardStore,
  ) {}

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
        routeMode: this.dashboard.getRoute(),
      }
    );
  }

  listStatuses(): HostStatus[] {
    return [...this.statuses.values()];
  }

  async probeHost(host: FriendHost): Promise<HostStatus> {
    const globalRoute = this.dashboard.getRoute();
    const mode: SshRouteMode = effectiveRouteMode(host, globalRoute);
    const previous = this.getStatus(host.id);
    const now = new Date().toISOString();
    let plan;
    try {
      plan = planRoutes(host, globalRoute, this.dashboard.getSocks5());
    } catch (err) {
      const status: HostStatus = {
        hostId: host.id,
        online: false,
        lastSeen: previous.lastSeen,
        lastChecked: now,
        latencyMs: null,
        error: err instanceof Error ? err.message : String(err),
        activeRoute: null,
        activeRouteLabel: null,
        routeMode: mode,
      };
      this.statuses.set(host.id, status);
      return status;
    }

    const errors: string[] = [];
    for (const attempt of plan.attempts) {
      const probeHost = attempt.socks5?.enabled ? attempt.socks5.host : attempt.endpoint.host;
      const probePort = attempt.socks5?.enabled ? attempt.socks5.port : attempt.endpoint.port;
      const result = await tcpProbe(probeHost, probePort, this.timeoutMs);
      if (result.online) {
        const status: HostStatus = {
          hostId: host.id,
          online: true,
          lastSeen: now,
          lastChecked: now,
          latencyMs: result.latencyMs,
          error: null,
          activeRoute: attempt.id,
          activeRouteLabel: attempt.socks5?.enabled ? `${routeLabel(attempt.id)} SOCKS5` : routeLabel(attempt.id),
          routeMode: mode,
        };
        this.statuses.set(host.id, status);
        return status;
      }
      errors.push(
        attempt.socks5?.enabled
          ? `${routeLabel(attempt.id)} SOCKS5 ${probeHost}:${probePort}: ${result.error ?? "unreachable"}`
          : `${routeLabel(attempt.id)} ${attempt.endpoint.host}:${attempt.endpoint.port}: ${result.error ?? "unreachable"}`,
      );
    }

    const status: HostStatus = {
      hostId: host.id,
      online: false,
      lastSeen: previous.lastSeen,
      lastChecked: now,
      latencyMs: null,
      error: errors.join("; ") || "No SSH route reachable",
      activeRoute: null,
      activeRouteLabel: null,
      routeMode: mode,
    };
    this.statuses.set(host.id, status);
    return status;
  }

  async probeAll(): Promise<HostStatus[]> {
    const hosts = await this.listHosts();
    const known = new Set(hosts.map((host) => host.id));
    for (const id of this.statuses.keys()) {
      if (!known.has(id)) this.statuses.delete(id);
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
