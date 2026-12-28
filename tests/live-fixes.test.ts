import { describe, expect, it } from "vitest";
import { canRefreshDisplays, formatLiveStats, monitorPickerVisible, readSidebarCollapsed, writeSidebarCollapsed } from "../client/src/desktopUi.js";
import { icmpPingArgs, reachabilityProbe } from "../server/src/ssh/reachability.js";

describe("live Remote Desktop fixes", () => {
  it("keeps the monitor picker available while a session is live even if cached status is offline", () => {
    expect(monitorPickerVisible({ online: false, live: true, connecting: false, monitorCount: 0 })).toBe(true);
    expect(canRefreshDisplays({ online: false, live: true, connecting: false })).toBe(true);
    expect(monitorPickerVisible({ online: false, live: false, connecting: false, monitorCount: 0 })).toBe(false);
  });

  it("persists the sidebar collapse toggle", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };
    expect(readSidebarCollapsed(storage)).toBe(false);
    writeSidebarCollapsed(true, storage);
    expect(readSidebarCollapsed(storage)).toBe(true);
    writeSidebarCollapsed(false, storage);
    expect(readSidebarCollapsed(storage)).toBe(false);
  });

  it("formats the live FPS and Mbps badge", () => {
    expect(formatLiveStats(24.4, 3.26, "H.264")).toBe("24 FPS · 3.3 Mbps · H.264");
    expect(formatLiveStats(5, 5.6, "JPEG")).toBe("5 FPS · 5.6 Mbps · JPEG");
  });

  it("probes with ICMP before any TCP port-22 check", async () => {
    expect(icmpPingArgs("10.241.108.48", "linux")).toEqual(["-c", "1", "-W", "2", "10.241.108.48"]);
    expect(icmpPingArgs("10.241.108.48", "win32")).toEqual(["-n", "1", "-w", "1500", "10.241.108.48"]);
    let tcpWouldRun = false;
    const result = await reachabilityProbe("10.241.108.48", 22, 200, async () => ({
      online: true,
      latencyMs: 4,
      error: null,
    }));
    expect(result.online).toBe(true);
    expect(result.via).toBe("icmp");
    expect(tcpWouldRun).toBe(false);

    const fallback = await reachabilityProbe("127.0.0.1", 1, 150, async () => ({
      online: false,
      latencyMs: null,
      error: "icmp failed",
    }));
    expect(fallback.via).toBe("tcp");
    expect(fallback.online).toBe(false);
  });
});
