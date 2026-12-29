import request from "supertest";
import type { Client } from "ssh2";
import { describe, expect, it } from "vitest";
import { PROCESS_JSON_MARKER } from "../server/src/processes/script.js";
import type { SshRouteId } from "../server/src/types.js";
import { createFakeConn, type FakeResult } from "./fake-ssh.js";
import { makeTempEnv, sampleHost } from "./helpers.js";

async function setup(handler?: (script: string) => FakeResult, route: SshRouteId = "lab") {
  const env = await makeTempEnv();
  const created = await request(env.app).post("/api/hosts").send(sampleHost);
  const id = created.body.host.id as string;
  const scripts: string[] = [];
  if (handler) {
    env.ctx.ssh.withSsh = async <T>(_host: unknown, fn: (conn: Client, route: SshRouteId) => Promise<T>) => {
      const conn = createFakeConn((script) => {
        scripts.push(script);
        return handler(script);
      });
      try {
        return await fn(conn, route);
      } finally {
        conn.end();
      }
    };
  }
  return { ...env, id, scripts };
}

describe("processes API", () => {
  it("returns 404 for an unknown host", async () => {
    const { app } = await makeTempEnv();
    expect((await request(app).get("/api/hosts/nope/processes")).status).toBe(404);
    expect((await request(app).post("/api/hosts/nope/processes/kill").send({ pid: 10, name: "a.exe" })).status).toBe(404);
  });

  it("lists processes over the selected SSH route", async () => {
    const { app, id, scripts } = await setup(() => ({
      stdout: `${PROCESS_JSON_MARKER}${JSON.stringify({
        cores: 4,
        gpuAvailable: false,
        processes: [{ pid: 321, ppid: 1, name: "notepad.exe", path: "C:\\Windows\\notepad.exe", session: 1, cpu: 2.25, ws: 10485760, io: 0, gpu: null }],
      })}\r\n`,
    }));
    const res = await request(app).get(`/api/hosts/${id}/processes`);
    expect(res.status).toBe(200);
    expect(res.body.routeLabel).toBe("Direct");
    expect(res.body.gpuAvailable).toBe(false);
    expect(res.body.processes[0]).toMatchObject({ pid: 321, cpuPercent: 2.3, ramMb: 10, gpuPercent: null, folder: "C:\\Windows" });
    expect(scripts.some((script) => script.includes("Win32_Process"))).toBe(true);
  });

  it("returns 502 when the remote output cannot be parsed", async () => {
    const { app, id } = await setup(() => ({ stdout: "Access is denied." }));
    const res = await request(app).get(`/api/hosts/${id}/processes`);
    expect(res.status).toBe(502);
  });

  it("blocks protected processes before opening SSH", async () => {
    const { app, id, scripts } = await setup(() => ({ stdout: "DHD_KILL=OK|1" }));
    const cases: Array<{ pid: number; name: string }> = [
      { pid: 4, name: "System" },
      { pid: 0, name: "System Idle Process" },
      { pid: 700, name: "lsass.exe" },
      { pid: 701, name: "csrss.exe" },
      { pid: 702, name: "WINLOGON.EXE" },
      { pid: 703, name: "sshd.exe" },
      { pid: 704, name: "ZeroTier-One_x64.exe" },
      { pid: 705, name: "zerotier-one.exe" },
      { pid: 706, name: "tailscaled.exe" },
      { pid: 707, name: "services.exe" },
      { pid: 708, name: "smss.exe" },
      { pid: 709, name: "wininit.exe" },
      { pid: 4, name: "renamed.exe" },
    ];
    for (const body of cases) {
      const res = await request(app).post(`/api/hosts/${id}/processes/kill`).send(body);
      expect(res.status, body.name).toBe(403);
      expect(res.body.protected).toBe(true);
    }
    expect(scripts).toHaveLength(0);
  });

  it("validates the kill request body", async () => {
    const { app, id } = await setup(() => ({ stdout: "" }));
    expect((await request(app).post(`/api/hosts/${id}/processes/kill`).send({ pid: "12", name: "a.exe" })).status).toBe(400);
    expect((await request(app).post(`/api/hosts/${id}/processes/kill`).send({ pid: 12 })).status).toBe(400);
    expect((await request(app).post(`/api/hosts/${id}/processes/kill`).send({ pid: -3, name: "a.exe" })).status).toBe(400);
  });

  it("kills silently and maps remote guard outcomes", async () => {
    let reply = "DHD_KILL=OK|3";
    const { app, id, scripts } = await setup(() => ({ stdout: reply }));
    const ok = await request(app).post(`/api/hosts/${id}/processes/kill`).send({ pid: 5000, name: "chrome.exe", tree: true });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, killed: 3, tree: true });
    const killScript = scripts.find((script) => script.includes("$targetPid = 5000"));
    expect(killScript).toContain("$tree = $true");
    expect(killScript).toContain("$expected = 'chrome'");

    reply = "DHD_KILL=BLOCKED|sshd.exe (child of chrome.exe)";
    expect((await request(app).post(`/api/hosts/${id}/processes/kill`).send({ pid: 5000, name: "chrome.exe", tree: true })).status).toBe(403);
    reply = "DHD_KILL=MISMATCH|notepad.exe";
    expect((await request(app).post(`/api/hosts/${id}/processes/kill`).send({ pid: 5000, name: "chrome.exe" })).status).toBe(409);
    reply = "DHD_KILL=NOTFOUND";
    expect((await request(app).post(`/api/hosts/${id}/processes/kill`).send({ pid: 5000, name: "chrome.exe" })).status).toBe(404);
    reply = "DHD_KILL=FAILED|Access is denied";
    const failed = await request(app).post(`/api/hosts/${id}/processes/kill`).send({ pid: 5000, name: "chrome.exe" });
    expect(failed.status).toBe(502);
    expect(failed.body.error).toContain("Access is denied");
  });
});
