import fs from "node:fs/promises";
import path from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { makeTempEnv, sampleHost } from "./helpers.js";

describe("API endpoints", () => {
  it("serves health without auth", async () => {
    const { app } = await makeTempEnv();
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.name).toBe("DarkHelpDesk");
  });

  it("creates, lists, updates, and deletes hosts", async () => {
    const { app } = await makeTempEnv();
    const created = await request(app).post("/api/hosts").send(sampleHost);
    expect(created.status).toBe(201);
    const id = created.body.host.id as string;

    const listed = await request(app).get("/api/hosts");
    expect(listed.body.hosts).toHaveLength(1);

    const updated = await request(app).put(`/api/hosts/${id}`).send({ ...sampleHost, notes: "lab note" });
    expect(updated.body.host.notes).toBe("lab note");

    const removed = await request(app).delete(`/api/hosts/${id}`);
    expect(removed.status).toBe(200);
    const empty = await request(app).get("/api/hosts");
    expect(empty.body.hosts).toHaveLength(0);
  });

  it("rejects invalid host payloads", async () => {
    const { app } = await makeTempEnv();
    const res = await request(app).post("/api/hosts").send({ ...sampleHost, zerotierIp: "8.8.8.8" });
    expect(res.status).toBe(400);
  });

  it("protects the archive browser from path traversal", async () => {
    const { app, env } = await makeTempEnv();
    await fs.mkdir(path.join(env.logRoot, "Alex (ALEX-PC)", "2026-12-19_15-04-05"), { recursive: true });
    await fs.writeFile(path.join(env.logRoot, "Alex (ALEX-PC)", "2026-12-19_15-04-05", "verbose-scan.log"), "ok\n");

    const ok = await request(app).get("/api/archives/file").query({ path: "Alex (ALEX-PC)/2026-12-19_15-04-05/verbose-scan.log" });
    expect(ok.status).toBe(200);
    expect(ok.body.text).toContain("ok");

    const traversal = await request(app).get("/api/archives/file").query({ path: "../secret.txt" });
    expect(traversal.status).toBe(400);

    const encoded = await request(app).get("/api/archives/raw").query({ path: "%2e%2e/%2e%2e/etc/passwd" });
    expect(encoded.status).toBe(400);
  });

  it("requires a PIN when dashboard auth is enabled", async () => {
    const { app } = await makeTempEnv({ dashboardPin: "2468" });
    const denied = await request(app).get("/api/hosts");
    expect(denied.status).toBe(401);

    const bad = await request(app).post("/api/auth/login").send({ pin: "0000" });
    expect(bad.status).toBe(401);

    const login = await request(app).post("/api/auth/login").send({ pin: "2468" });
    expect(login.status).toBe(200);
    const cookieHeader = login.headers["set-cookie"];
    const cookie = Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader;
    expect(cookie).toBeTruthy();

    const allowed = await request(app).get("/api/hosts").set("Cookie", cookie ?? "");
    expect(allowed.status).toBe(200);
  });

  it("returns live log lines and settings", async () => {
    const { app, ctx } = await makeTempEnv();
    await ctx.liveLog.append("[Alex | ALEX-PC | 15:04:05] hello");
    const logs = await request(app).get("/api/logs/live").query({ q: "Alex" });
    expect(logs.status).toBe(200);
    expect(logs.body.lines.join("\n")).toContain("hello");

    const settings = await request(app).get("/api/settings");
    expect(settings.body.port).toBe(3844);
    expect(settings.body.authEnabled).toBe(false);
    expect(settings.body.sshRoute).toBe("auto");
    expect(settings.body.socks5Enabled).toBe(false);
    expect(settings.body.socks5Host).toBe("127.0.0.1");
    expect(settings.body.socks5Port).toBe(1080);
    expect(settings.body.relayMode).toBe("off");
    expect(settings.body.relayEnabled).toBe(false);
    expect(settings.body.silentMode).toBe(true);
  });

  it("loads legacy host route fields and still accepts the old ssh-route API", async () => {
    const { app } = await makeTempEnv();
    const created = await request(app).post("/api/hosts").send({
      ...sampleHost,
      routes: { grokbot: { host: "127.0.0.1", port: 2201 } },
    });
    expect(created.status).toBe(201);
    expect(created.body.host.routes.lab.host).toBe("10.241.0.10");
    expect(created.body.host.routes.grokbot.port).toBe(2201);

    const updated = await request(app).put("/api/settings/ssh-route").send({ sshRoute: "grokbot" });
    expect(updated.status).toBe(200);
    expect(updated.body.sshRoute).toBe("grokbot");

    const settings = await request(app).get("/api/settings");
    expect(settings.body.sshRoute).toBe("grokbot");
    expect(settings.body.socks5Enabled).toBe(false);
  });

  it("reports /api/status from SSH-banner probes", async () => {
    const { app } = await makeTempEnv();
    await request(app).post("/api/hosts").send(sampleHost);
    const status = await request(app).get("/api/status");
    expect(status.status).toBe(200);
    expect(status.body.statuses).toHaveLength(1);
    expect(status.body.statuses[0].online).toBe(false);
  });
});
