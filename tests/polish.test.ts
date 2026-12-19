import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { parseAdapterType } from "../server/src/remote/network.js";
import { stripFrameAncestors, stripFrameHeaders } from "../server/src/remote/proxy.js";
import { TunnelManager } from "../server/src/remote/tunnels.js";
import { classifyReadiness, parseLinkSpeedMbps, parseWifiSignal } from "../server/src/remote/verdict.js";
import { localVncManifest, vncCacheCheckScript, vncCleanupScript, vncClearCacheScript } from "../server/src/remote/vnc.js";
import { parseLoadOutput, LOAD_JSON_MARKER } from "../server/src/processes/script.js";
import { captureOrchestratorScript } from "../server/src/screenshots/script.js";
import { resolveRelayMode } from "../server/src/types.js";
import type { SshGateway } from "../server/src/ssh/client.js";
import type { FriendHost } from "../server/src/types.js";
import { makeTempEnv } from "./helpers.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const host: FriendHost = {
  id: "host-1",
  name: "Alex",
  hostname: "ALEX-PC",
  zerotierIp: "10.241.0.10",
  sshUsername: "alex",
  sshPort: 22,
  sshKeyPath: "/tmp/missing-key",
  notes: "",
  routes: { lab: { host: "10.241.0.10", port: 22 }, grokbot: null },
  routeOverride: "inherit",
  primaryRoute: "lab",
  autoFailover: true,
};

describe("network check parsers and readiness", () => {
  it("parses Gbps, Mbps, and Kbps without mangling 2.4 Gbps into 3 Mbps", () => {
    expect(parseLinkSpeedMbps("LINK_MBPS=2400")).toBe(2400);
    expect(parseLinkSpeedMbps("LinkSpeed : 2.4 Gbps")).toBe(2400);
    expect(parseLinkSpeedMbps("LinkSpeed : 3 Gbps")).toBe(3000);
    expect(parseLinkSpeedMbps("LinkSpeed : 866.7 Mbps")).toBe(866.7);
    expect(parseLinkSpeedMbps("LinkSpeed : 500 Kbps")).toBe(0.5);
  });

  it("reads structured Wi-Fi fields and adapter type", () => {
    const wifi = parseWifiSignal("WIFI_SSID=LabNet\nWIFI_SIGNAL=77\nWIFI_BAND=5/6 GHz\n");
    expect(wifi).toMatchObject({ ssid: "LabNet", signalPercent: 77, band: "5/6 GHz" });
    expect(parseAdapterType("ADAPTER_TYPE=Ethernet\nLINK_MBPS=1000\n")).toBe("Ethernet");
    expect(parseAdapterType("ADAPTER_TYPE=Wi-Fi\nWIFI_SSID=LabNet\n")).toBe("Wi-Fi");
  });

  it("labels multi-hop relay links as Relay / Low-Data OK", () => {
    expect(classifyReadiness({ sshLatencyMs: 320, sshJitterMs: 45, sshMbps: 1.7 })).toBe("Relay / Low-Data OK");
    expect(classifyReadiness({ sshLatencyMs: 250, sshJitterMs: 30, sshMbps: 2 })).toBe("Relay / Low-Data OK");
    expect(classifyReadiness({ sshLatencyMs: 40, sshJitterMs: 8, sshMbps: 20 })).toBe("Smooth");
    expect(classifyReadiness({ sshLatencyMs: 620, sshJitterMs: 20, sshMbps: 3 })).toBe("CLI Only");
  });
});

describe("root-path tunnel proxy", () => {
  it("strips iframe-busting headers and frame-ancestors", () => {
    const headers = stripFrameHeaders({
      "content-type": "text/html",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'self'; frame-ancestors 'none'; img-src *",
    });
    expect(headers["x-frame-options"]).toBeUndefined();
    expect(String(headers["content-security-policy"])).toContain("default-src 'self'");
    expect(String(headers["content-security-policy"])).not.toMatch(/frame-ancestors/i);
    expect(stripFrameAncestors("frame-ancestors 'none'; default-src 'self'")).toBe("default-src 'self'");
  });

  it("serves an HTTP router UI at / on the dedicated tunnel port and closes it", async () => {
    const site = http.createServer((req, res) => {
      if (req.url === "/js/app.js") {
        res.writeHead(200, { "Content-Type": "application/javascript" });
        res.end("window.router=true");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html",
        "X-Frame-Options": "SAMEORIGIN",
        "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
      });
      res.end("<html><body>glinet-ok</body></html>");
    });
    await listenPreferred(site, [8080]);

    const fakeConn = Object.assign(new EventEmitter(), {
      forwardOut(
        _srcIp: string,
        _srcPort: number,
        dstIp: string,
        dstPort: number,
        cb: (err: Error | undefined, stream: net.Socket) => void,
      ) {
        const stream = net.connect(dstPort, dstIp, () => cb(undefined, stream));
        stream.on("error", (err) => cb(err, stream));
      },
      end() {
        // Test double.
      },
    });
    const ssh = {
      connect: async () => ({ conn: fakeConn, route: "lab", endpointHost: "127.0.0.1", endpointPort: 22 }),
    } as unknown as SshGateway;
    const manager = new TunnelManager(ssh, "127.0.0.1", 18240, 18260, 10_000);
    const tunnel = await manager.open(host, "127.0.0.1", 8080);
    expect(tunnel.httpPreview).toBe(true);
    expect(tunnel.localHost).toBe("0.0.0.0");

    const page = await fetch(`http://127.0.0.1:${tunnel.localPort}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("glinet-ok");
    expect(page.headers.get("x-frame-options")).toBeNull();
    expect(page.headers.get("content-security-policy") ?? "").not.toMatch(/frame-ancestors/i);

    const asset = await fetch(`http://127.0.0.1:${tunnel.localPort}/js/app.js`);
    expect(await asset.text()).toContain("window.router=true");

    await manager.close(tunnel.id);
    await expect(fetch(`http://127.0.0.1:${tunnel.localPort}/`)).rejects.toBeTruthy();
    await manager.closeAll();
    await closeServer(site);
  });
});

describe("cached VNC binaries and relay screenshots", () => {
  it("builds a size/hash cache check and keeps binaries after cleanup", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dhd-vnc-"));
    const file = path.join(dir, "tvnserver.exe");
    await fs.writeFile(file, "portable-vnc");
    const manifest = await localVncManifest([file]);
    expect(manifest[0]?.name).toBe("tvnserver.exe");
    expect(manifest[0]?.sha256).toHaveLength(64);
    const script = vncCacheCheckScript(manifest);
    expect(script).toContain("CACHE_HIT");
    expect(script).toContain("CACHE_MISS");
    expect(script).toContain("DarkHelpDesk-VNC");
    expect(script).toContain(String(manifest[0]?.size));
    expect(vncCleanupScript("DHDVNCtest")).not.toContain("Remove-Item -Recurse -Force $remoteDir");
    expect(vncClearCacheScript()).toContain("VNC_CACHE_CLEARED");
  });

  it("emits quality-85 JPEG capture with 250 ms polling in Relay mode", () => {
    const jpeg = captureOrchestratorScript("DarkHelpDesk-Cap-jpeg", { jpeg: true, pollMs: 250 });
    expect(jpeg).toContain("mon-");
    expect(jpeg).toContain(".jpg");
    expect(jpeg).toContain("image/jpeg");
    expect(jpeg).toContain("[long]85");
    expect(jpeg).toContain("Start-Sleep -Milliseconds 250");
    expect(jpeg).toContain("mon-*.jpg");
    const png = captureOrchestratorScript("DarkHelpDesk-Cap-png");
    expect(png).toContain("ImageFormat]::Png");
    expect(png).toContain("Start-Sleep -Milliseconds 400");
  });

  it("parses the lightweight process load payload", () => {
    const load = parseLoadOutput(
      `${LOAD_JSON_MARKER}${JSON.stringify({
        cpuPercent: 12.5,
        ramUsedGb: 8.2,
        ramTotalGb: 16,
        ramPercent: 51.3,
        gpuPercent: 4,
        gpuTempC: 61,
        vramUsedMb: 1024,
        vramTotalMb: 8192,
        sampledAt: "2026-12-19T00:00:00.000Z",
      })}`,
    );
    expect(load.cpuPercent).toBe(12.5);
    expect(load.ramTotalGb).toBe(16);
    expect(load.gpuTempC).toBe(61);
  });
});

describe("relay mode settings", () => {
  it("defaults ON for Grok Bot unless overridden and persists the preference", async () => {
    expect(resolveRelayMode({ relayMode: "auto", sshRoute: "grokbot" })).toBe(true);
    expect(resolveRelayMode({ relayMode: "auto", sshRoute: "lab" })).toBe(false);
    expect(resolveRelayMode({ relayMode: "off", sshRoute: "grokbot" })).toBe(false);

    const { app } = await makeTempEnv();
    const initial = await request(app).get("/api/settings");
    expect(initial.body.relayMode).toBe("auto");
    expect(initial.body.relayEnabled).toBe(false);

    await request(app).put("/api/settings/ssh-route").send({ sshRoute: "grokbot" });
    const grok = await request(app).get("/api/settings");
    expect(grok.body.relayEnabled).toBe(true);

    const saved = await request(app).put("/api/settings/relay-mode").send({ relayMode: "off" });
    expect(saved.body.relayEnabled).toBe(false);
    const settings = await request(app).get("/api/settings");
    expect(settings.body.relayMode).toBe("off");
    expect(settings.body.relayEnabled).toBe(false);
  });
});

async function listenPreferred(server: http.Server, ports: number[]): Promise<number> {
  for (const port of ports) {
    const bound = await new Promise<boolean>((resolve) => {
      const onError = () => {
        server.off("error", onError);
        resolve(false);
      };
      server.once("error", onError);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", onError);
        resolve(true);
      });
    });
    if (bound) return port;
  }
  throw new Error("Unable to bind a test HTTP port");
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}
