import { describe, expect, it } from "vitest";
import { defaultMicCapture, encodeJson, encodePacket, PacketReader, PacketType } from "../server/src/remote/webrtc-protocol.js";
import { startWebrtcScript, webrtcCleanupScript, webrtcOrphanCleanupScript } from "../server/src/remote/webrtc.js";
import { PROBE_OFFLINE_STREAK, ProbeService } from "../server/src/hosts/probe.js";
import { DashboardStore } from "../server/src/dashboard/store.js";
import { isTransientSshError, openLoopbackForward } from "../server/src/ssh/client.js";
import { startVncScript } from "../server/src/remote/vnc.js";
import { makeTempEnv, sampleHost } from "./helpers.js";
import { parseHostInput } from "../server/src/hosts/schema.js";
import request from "supertest";
import net from "node:net";

describe("WebRTC protocol and mixer defaults", () => {
  it("round-trips framed JSON packets", () => {
    const reader = new PacketReader();
    const packets = reader.push(encodeJson({ type: "hello", codec: "webrtc" }));
    expect(packets).toHaveLength(1);
    expect(packets[0]?.kind).toBe(PacketType.json);
    expect(JSON.parse(packets[0]!.payload.toString("utf8")).type).toBe("hello");
  });

  it("keeps mic capture off by default", () => {
    expect(defaultMicCapture()).toBe(false);
    const packet = encodePacket(PacketType.audio, Buffer.from([0xff]));
    expect(packet.subarray(0, 4).toString("ascii")).toBe("DHD1");
  });

  it("starts the streamer hidden on loopback and cleans the task", () => {
    const start = startWebrtcScript("C:\\Users\\alex\\AppData\\Local\\Temp\\DarkHelpDesk-WebRTC\\dhd-webrtc.exe", "DHDWebRTCtest", false);
    expect(start).toContain("127.0.0.1:5910");
    expect(start).toContain("-Hidden");
    expect(start).toContain("WEBRTC_READY");
    expect(start).toContain("New-NetFirewallRule");
    const cleanup = webrtcCleanupScript("DHDWebRTCtest");
    expect(cleanup).toContain("Unregister-ScheduledTask");
    expect(cleanup).toContain("WEBRTC_CLEANUP_OK");
    expect(cleanup).not.toContain("Remove-Item -Recurse -Force $remoteDir");
    const orphans = webrtcOrphanCleanupScript();
    expect(orphans).toContain("Get-ScheduledTask -TaskName 'DHDWebRTC*'");
    expect(orphans).toContain("Stop-ScheduledTask");
    expect(orphans).toContain("Unregister-ScheduledTask");
    expect(orphans).toContain("dhd-webrtc.exe");
    expect(orphans).toContain("DarkHelpDesk-WebRTC-*");
    expect(orphans).not.toContain("State -eq 'Running'");
  });
});

describe("VNC tunnel and timeout hardening", () => {
  it("prefers netstat loopback checks and a longer bind wait", () => {
    const script = startVncScript("tight", "C:\\Windows\\Temp\\DarkHelpDesk-VNC\\tvnserver.exe", "DHDVNCtest", "Abcd1234");
    expect(script).toContain("Prefer netstat");
    expect(script).toContain("AddSeconds(30)");
    expect(script).toContain("::1");
    expect(script).toContain("'LoopbackOnly' -Value 1");
  });

  it("classifies the Mainframe-style SSH timeout and reset as transient", () => {
    expect(isTransientSshError(new Error("Remote command timed out after 20000 ms"))).toBe(true);
    expect(isTransientSshError(new Error("read ECONNRESET"))).toBe(true);
    expect(isTransientSshError(new Error("Temporary VNC service did not bind"))).toBe(false);
  });

  it("exports a dual-stack loopback forward helper", () => {
    expect(typeof openLoopbackForward).toBe("function");
  });
});

describe("Remote Desktop errors never mark a host offline", () => {
  it("keeps a previously online host online after a single missed probe", async () => {
    const ssh = await listenBanner("SSH-2.0-OpenSSH_9.6");
    const { env } = await makeTempEnv();
    const dashboard = new DashboardStore(env.dashboardPath);
    await dashboard.load();
    const host = { id: "rd-host", ...parseHostInput({ ...sampleHost, routes: { lab: { host: "127.0.0.1", port: ssh.port } } }) };
    let pingOnline = true;
    const probes = new ProbeService(300, 60000, async () => [host], dashboard, null, async () => ({
      online: pingOnline,
      latencyMs: pingOnline ? 1 : null,
      error: pingOnline ? null : "icmp failed",
    }));
    const online = await probes.probeHost(host);
    expect(online.online).toBe(true);
    await ssh.close();
    pingOnline = false;
    const missed = await probes.probeHost(host);
    expect(missed.online).toBe(true);
    expect(PROBE_OFFLINE_STREAK).toBe(3);
    await probes.probeHost(host);
    const offline = await probes.probeHost(host);
    expect(offline.online).toBe(false);
  });

  it("returns a WebRTC tools hint without changing host reachability", async () => {
    const { app, ctx } = await makeTempEnv();
    const created = await request(app).post("/api/hosts").send(sampleHost);
    const id = created.body.host.id as string;
    ctx.probes.noteReachable(id, 4);
    const started = await request(app).post(`/api/hosts/${id}/webrtc/start`).send({});
    expect(started.status).toBe(409);
    expect(started.body.fallback).toBe("vnc");
    const hosts = await request(app).get("/api/hosts");
    expect(hosts.body.hosts[0].status.online).toBe(true);
  });

  it("returns a VNC tools error without flipping the host offline", async () => {
    const { app, ctx } = await makeTempEnv();
    const created = await request(app).post("/api/hosts").send(sampleHost);
    const id = created.body.host.id as string;
    ctx.probes.noteReachable(id, 3);
    const started = await request(app).post(`/api/hosts/${id}/vnc/start`);
    expect(started.status).toBe(409);
    const hosts = await request(app).get("/api/hosts");
    expect(hosts.body.hosts[0].status.online).toBe(true);
  });
});

async function listenBanner(banner: string): Promise<{ port: number; close: () => Promise<void> }> {
  const server = net.createServer((socket) => {
    socket.write(`${banner}\r\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
