import net from "node:net";
import { describe, expect, it } from "vitest";
import { DashboardStore } from "../server/src/dashboard/store.js";
import { parseHostInput, parseHostsFile } from "../server/src/hosts/schema.js";
import { ProbeService } from "../server/src/hosts/probe.js";
import { planRoutes } from "../server/src/ssh/routes.js";
import { makeTempEnv, sampleHost } from "./helpers.js";

function listen(port = 0): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to bind test port"));
        return;
      }
      resolve({
        port: address.port,
        close: () =>
          new Promise((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}

describe("SSH route planning and failover", () => {
  it("normalizes legacy hosts to a Lab route and inherit override", () => {
    const parsed = parseHostInput(sampleHost);
    expect(parsed.routes.lab).toEqual({ host: "10.241.0.10", port: 22 });
    expect(parsed.routes.grokbot).toBeNull();
    expect(parsed.routeOverride).toBe("inherit");
    expect(parsed.primaryRoute).toBe("lab");
    expect(parsed.autoFailover).toBe(true);
  });

  it("accepts Grok Bot reverse-forward endpoints and Lab jump hosts", () => {
    const parsed = parseHostInput({
      ...sampleHost,
      routes: {
        lab: { host: "10.241.0.10", port: 22 },
        grokbot: { host: "127.0.0.1", port: 2201 },
      },
      routeOverride: "auto",
      primaryRoute: "lab",
      autoFailover: true,
    });
    expect(parsed.routes.grokbot).toEqual({ host: "127.0.0.1", port: 2201 });
  });

  it("reads mixed legacy and routed hosts from hosts.json", () => {
    const hosts = parseHostsFile({
      hosts: [
        { id: "legacy", ...sampleHost },
        {
          id: "routed",
          ...sampleHost,
          name: "Blair",
          zerotierIp: "10.241.0.11",
          routes: { grokbot: { host: "127.0.0.1", port: 2202 } },
        },
      ],
    });
    expect(hosts[0]?.routes.lab.host).toBe("10.241.0.10");
    expect(hosts[1]?.routes.grokbot?.port).toBe(2202);
  });

  it("plans a single route when Grok Bot or Lab is selected", () => {
    const host = { id: "1", ...parseHostInput({
      ...sampleHost,
      routes: { grokbot: { host: "127.0.0.1", port: 2201 } },
    }) };
    expect(planRoutes(host, "lab").attempts.map((item) => item.id)).toEqual(["lab"]);
    expect(planRoutes(host, "grokbot").attempts[0]?.endpoint).toEqual({ host: "127.0.0.1", port: 2201 });
  });

  it("fails over from the primary route to the secondary route in Auto mode", () => {
    const host = { id: "1", ...parseHostInput({
      ...sampleHost,
      routes: { grokbot: { host: "127.0.0.1", port: 2201 } },
      primaryRoute: "lab",
      autoFailover: true,
    }) };
    expect(planRoutes(host, "auto").attempts.map((item) => item.id)).toEqual(["lab", "grokbot"]);
  });

  it("honors a per-host override over the global SSH route", () => {
    const host = { id: "1", ...parseHostInput({
      ...sampleHost,
      routes: { grokbot: { host: "127.0.0.1", port: 2201 } },
      routeOverride: "grokbot",
    }) };
    expect(planRoutes(host, "lab").attempts.map((item) => item.id)).toEqual(["grokbot"]);
  });

  it("marks a host online via the secondary route when the primary port is closed", async () => {
    const secondary = await listen();
    const { env } = await makeTempEnv();
    const dashboard = new DashboardStore(env.dashboardPath);
    await dashboard.load();
    await dashboard.setRoute("auto");

    const host = {
      id: "failover-host",
      ...parseHostInput({
        ...sampleHost,
        routes: {
          lab: { host: "127.0.0.1", port: 1 },
          grokbot: { host: "127.0.0.1", port: secondary.port },
        },
        primaryRoute: "lab",
        autoFailover: true,
      }),
    };

    const probes = new ProbeService(300, 60000, async () => [host], dashboard);
    const status = await probes.probeHost(host);
    await secondary.close();

    expect(status.online).toBe(true);
    expect(status.activeRoute).toBe("grokbot");
    expect(status.activeRouteLabel).toBe("Grok Bot");
  });
});
