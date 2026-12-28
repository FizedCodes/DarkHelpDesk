import fs from "node:fs/promises";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import request from "supertest";
import type { Client } from "ssh2";
import { describe, expect, it } from "vitest";
import { screenshotCacheUrl } from "../client/src/monitorLayout.js";
import { LOAD_QUERY_SCRIPT, PROCESS_JSON_MARKER, PROCESS_QUERY_SCRIPT } from "../server/src/processes/script.js";
import { ScreenshotCache } from "../server/src/screenshots/cache.js";
import type { SshRouteId } from "../server/src/types.js";
import { createFakeConn } from "./fake-ssh.js";
import { makeTempEnv, sampleHost } from "./helpers.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

describe("process GPU queries, orphan watchdog, and screenshot cache serving", () => {
  it("drops Get-Counter, times out CIM, and self-exits before Lab's SSH timeout", () => {
    for (const script of [LOAD_QUERY_SCRIPT, PROCESS_QUERY_SCRIPT]) {
      expect(script).not.toContain("Get-Counter");
      expect(script).toContain("-OperationTimeoutSec");
      expect(script).toContain("System.Threading.Timer");
      expect(script).toContain("[Environment]::Exit(124)");
    }
    expect(LOAD_QUERY_SCRIPT).toContain("nvidia-smi");
    expect(LOAD_QUERY_SCRIPT).toContain("utilization.gpu");
    expect(LOAD_QUERY_SCRIPT).toContain("WaitForExit(2500)");
    expect(LOAD_QUERY_SCRIPT).toContain("Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -OperationTimeoutSec 3");
    expect(LOAD_QUERY_SCRIPT).toContain("Win32_Processor -OperationTimeoutSec 5");
    expect(LOAD_QUERY_SCRIPT).toContain("Win32_OperatingSystem -OperationTimeoutSec 5");
    expect(LOAD_QUERY_SCRIPT).toContain("Win32_SystemEnclosure -OperationTimeoutSec 5");
    expect(LOAD_QUERY_SCRIPT).toContain("Win32_Battery -OperationTimeoutSec 5");
    expect(LOAD_QUERY_SCRIPT).toContain("$gpu = $null");
    expect(LOAD_QUERY_SCRIPT).toContain("New-Object System.Threading.Timer($dhdWatchdogCallback, $null, 18000, -1)");
    expect(PROCESS_QUERY_SCRIPT).toContain("Win32_Process -Property $props -OperationTimeoutSec 5");
    expect(PROCESS_QUERY_SCRIPT).toContain("Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -OperationTimeoutSec 3");
    expect(PROCESS_QUERY_SCRIPT).toContain("New-Object System.Threading.Timer($dhdWatchdogCallback, $null, 40000, -1)");
  });

  it("coalesces concurrent /processes requests for the same host", async () => {
    const env = await makeTempEnv();
    const created = await request(env.app).post("/api/hosts").send(sampleHost);
    const id = created.body.host.id as string;
    let calls = 0;
    env.ctx.ssh.withSsh = async <T>(_host: unknown, fn: (conn: Client, route: SshRouteId) => Promise<T>) => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 80));
      const conn = createFakeConn(() => ({
        stdout: `${PROCESS_JSON_MARKER}${JSON.stringify({
          cores: 4,
          gpuAvailable: false,
          processes: [{ pid: 11, ppid: 1, name: "notepad.exe", path: "C:\\Windows\\notepad.exe", session: 1, cpu: 1, ws: 1024, io: 0, gpu: null }],
        })}\r\n`,
      }));
      try {
        return await fn(conn, "lab");
      } finally {
        conn.end();
      }
    };
    const [first, second] = await Promise.all([
      request(env.app).get(`/api/hosts/${id}/processes`),
      request(env.app).get(`/api/hosts/${id}/processes`),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.processes[0].pid).toBe(11);
    expect(second.body.processes[0].pid).toBe(11);
    expect(calls).toBe(1);
  });

  it("serves .cache screenshots with no-cache and rejects invalid filenames", async () => {
    const env = await makeTempEnv();
    expect(env.env.screenshotCacheDir).toContain(`${path.sep}.cache${path.sep}screenshots`);
    const created = await request(env.app).post("/api/hosts").send(sampleHost);
    const id = created.body.host.id as string;
    const latest = path.join(env.env.screenshotCacheDir, id, "latest");
    await fs.mkdir(latest, { recursive: true });
    await fs.writeFile(path.join(latest, "mon-1.png"), PNG);

    const ok = await request(env.app).get(`/api/hosts/${id}/screenshots/cache/latest/mon-1.png`);
    expect(ok.status).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-cache");
    expect(Buffer.from(ok.body).equals(PNG) || ok.body.length === PNG.length || ok.text.length > 0).toBe(true);

    expect((await request(env.app).get(`/api/hosts/${id}/screenshots/cache/latest/monitors.json`)).status).toBe(400);
    expect((await request(env.app).get(`/api/hosts/${id}/screenshots/cache/latest/../mon-1.png`)).status).toBeGreaterThanOrEqual(400);
    expect((await request(env.app).get(`/api/hosts/${id}/screenshots/cache/latest/notes.txt`)).status).toBe(400);
  });

  it("falls back to the newest image mtime when capturedAt is missing", async () => {
    const dir = path.join((await makeTempEnv()).env.screenshotCacheDir);
    const cache = new ScreenshotCache(dir);
    const latest = path.join(dir, "host-a", "latest");
    await fs.mkdir(latest, { recursive: true });
    const older = path.join(latest, "mon-1.png");
    const newer = path.join(latest, "mon-2.png");
    await fs.writeFile(older, PNG);
    await fs.writeFile(newer, PNG);
    const olderTime = new Date("2026-01-02T03:04:05.000Z");
    const newerTime = new Date("2026-06-07T08:09:10.000Z");
    await fs.utimes(older, olderTime, olderTime);
    await fs.utimes(newer, newerTime, newerTime);
    const slot = await cache.read("host-a");
    expect(slot.latest?.capturedAt).toBe(newerTime.toISOString());
  });

  it("renders Compare timestamps and cache-busts capture image URLs", async () => {
    const capturedAt = "2026-12-27T21:00:00.000Z";
    expect(screenshotCacheUrl("host-a", "latest", "mon-1.png", capturedAt)).toBe(
      `/api/hosts/host-a/screenshots/cache/latest/mon-1.png?v=${encodeURIComponent(capturedAt)}`,
    );
    const page = await readFile(path.join(root, "client/src/pages/FleetPage.tsx"), "utf8");
    expect(page).toContain("Previous capture");
    expect(page).toContain("Latest capture");
    expect(page).toContain("capture.capturedAt");
    expect(page).toContain("new Date(capture.capturedAt).toLocaleString()");
    expect(page).toContain("screenshotCacheUrl(compareHost.id, slot, file, capture.capturedAt)");
    expect(page).toContain("<time");
    expect(page).not.toContain("friend PC");
  });
});
