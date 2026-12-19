import fs from "node:fs/promises";
import path from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { makeTempEnv, sampleHost } from "./helpers.js";

describe("remote troubleshooting API", () => {
  it("reports missing portable VNC tools and includes tunnel settings", async () => {
    const { app, env } = await makeTempEnv();
    const tools = await request(app).get("/api/vnc/tools");
    expect(tools.status).toBe(200);
    expect(tools.body.ready).toBe(false);
    expect(tools.body.hint).toContain(env.vncToolsDir);

    const settings = await request(app).get("/api/settings");
    expect(settings.body.vncToolsReady).toBe(false);
    expect(settings.body.tunnelPortStart).toBe(18080);
    expect(settings.body.tunnelPortEnd).toBe(18180);
  });

  it("detects a portable VNC binary dropped into the tools directory", async () => {
    const { app, env } = await makeTempEnv();
    await fs.mkdir(env.vncToolsDir, { recursive: true });
    await fs.writeFile(path.join(env.vncToolsDir, "tvnserver.exe"), "fake");
    const tools = await request(app).get("/api/vnc/tools");
    expect(tools.body.ready).toBe(true);
    expect(tools.body.kind).toBe("tight");
  });

  it("rejects invalid SFTP paths and LAN tunnel targets before SSH", async () => {
    const { app } = await makeTempEnv();
    const created = await request(app).post("/api/hosts").send(sampleHost);
    const id = created.body.host.id as string;

    const traversal = await request(app).get(`/api/hosts/${id}/files`).query({ path: "C:\\Users\\..\\Windows" });
    expect(traversal.status).toBe(400);

    const unixPath = await request(app).get(`/api/hosts/${id}/files`).query({ path: "/etc/passwd" });
    expect(unixPath.status).toBe(400);

    const publicTunnel = await request(app).post(`/api/hosts/${id}/tunnels`).send({ targetIp: "1.1.1.1", targetPort: 80 });
    expect(publicTunnel.status).toBe(400);

    const listed = await request(app).get("/api/tunnels");
    expect(listed.status).toBe(200);
    expect(listed.body.tunnels).toEqual([]);
  });

  it("returns 409 when Remote Desktop starts without a local VNC binary", async () => {
    const { app } = await makeTempEnv();
    const created = await request(app).post("/api/hosts").send(sampleHost);
    const id = created.body.host.id as string;
    const started = await request(app).post(`/api/hosts/${id}/vnc/start`);
    expect(started.status).toBe(409);
    expect(started.body.error).toMatch(/tvnserver|winvnc|tools/i);
  });

  it("returns fallback file pins when SSH is unavailable", async () => {
    const { app } = await makeTempEnv();
    const created = await request(app).post("/api/hosts").send(sampleHost);
    const id = created.body.host.id as string;
    const pins = await request(app).get(`/api/hosts/${id}/files/pins`);
    expect(pins.status).toBe(200);
    expect(pins.body.pins["C:\\"]).toBe("C:\\");
    expect(pins.body.pins.Desktop).toContain("Desktop");
    expect(pins.body.pins.Downloads).toContain("Downloads");
    expect(pins.body.pins["AppData\\Local"]).toContain("AppData");
    expect(pins.body.pins.Temp).toBeTruthy();
    expect(pins.body.pins["C:\\ProgramData"]).toBe("C:\\ProgramData");
  });

  it("returns 404 for network checks against an unknown host", async () => {
    const { app } = await makeTempEnv();
    const missing = await request(app).post("/api/hosts/does-not-exist/network-check");
    expect(missing.status).toBe(404);
  });
});
