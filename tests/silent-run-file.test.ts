import { Duplex } from "node:stream";
import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { isClixmlNoise, silentActionScript } from "../server/src/actions/runner.js";
import { clampActionOutputWidth } from "../client/src/actionOutput.js";
import {
  buildRunFileCommand,
  parseRunFileSilent,
  runFileCleanupScript,
  runFileWorkDir,
  sanitizeRunArgs,
  sanitizeRunFilename,
  silentRunFileScript,
} from "../server/src/actions/run-file.js";
import { DashboardStore } from "../server/src/dashboard/store.js";
import { proxyPreviewHttp } from "../server/src/remote/proxy.js";
import type { TunnelManager } from "../server/src/remote/tunnels.js";
import { makeTempEnv, sampleHost } from "./helpers.js";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

vi.mock("../server/src/ssh/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/src/ssh/client.js")>();
  return {
    ...actual,
    openForward: vi.fn(),
  };
});

const { openForward } = await import("../server/src/ssh/client.js");

const servers: http.Server[] = [];
const sockets: net.Socket[] = [];

afterEach(async () => {
  vi.mocked(openForward).mockReset();
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        }),
    ),
  );
});

function listen(server: http.Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve(address.port);
    });
    server.on("error", reject);
  });
}

describe("silentMode dashboard setting", () => {
  it("defaults silentMode to true and persists PUT/PATCH /api/settings", async () => {
    const { app, env } = await makeTempEnv();
    const initial = await request(app).get("/api/settings");
    expect(initial.body.silentMode).toBe(true);

    const off = await request(app).put("/api/settings").send({ silentMode: false });
    expect(off.status).toBe(200);
    expect(off.body.silentMode).toBe(false);

    const patched = await request(app).patch("/api/settings").send({ silentMode: true });
    expect(patched.status).toBe(200);
    expect(patched.body.silentMode).toBe(true);

    const saved = JSON.parse(await fs.readFile(env.dashboardPath, "utf8")) as { silentMode: boolean };
    expect(saved.silentMode).toBe(true);

    const bad = await request(app).put("/api/settings").send({ silentMode: "nope" });
    expect(bad.status).toBe(400);
  });

  it("loads a legacy dashboard.json without silentMode as true", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dhd-silent-"));
    const dashboardPath = path.join(dir, "dashboard.json");
    await fs.writeFile(dashboardPath, `${JSON.stringify({ sshRoute: "auto", relayMode: "off" }, null, 2)}\n`);
    const store = new DashboardStore(dashboardPath);
    const prefs = await store.load();
    expect(prefs.silentMode).toBe(true);
    expect(store.isSilentMode()).toBe(true);
  });

  it("builds a Session 0 silent action script without a visible Repair window", () => {
    const script = silentActionScript("Write-Host 'flush'");
    expect(script).toContain("DarkHelpDesk silent action");
    expect(script).toContain("Write-Host 'flush'");
    expect(script).toContain("$ProgressPreference = 'SilentlyContinue'");
    expect(script).not.toContain("DarkHelpDesk Repair");
    expect(script).not.toContain("WindowStyle Normal");
  });

  it("strips PowerShell CLIXML progress noise from silent action output", () => {
    expect(isClixmlNoise("#< CLIXML")).toBe(true);
    expect(isClixmlNoise('<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">')).toBe(true);
    expect(isClixmlNoise("stderr: #< CLIXML")).toBe(true);
    expect(isClixmlNoise("Flushing DNS cache...")).toBe(false);
    expect(isClixmlNoise("Finished.")).toBe(false);
  });
});

describe("Run This validation and command building", () => {
  it("accepts supported extensions and rejects traversal or empty names", () => {
    expect(sanitizeRunFilename("fix.ps1")).toBe("fix.ps1");
    expect(sanitizeRunFilename("Setup.MSI")).toBe("Setup.MSI");
    expect(() => sanitizeRunFilename("")).toThrow(/required/i);
    expect(() => sanitizeRunFilename("../evil.exe")).toThrow(/path/i);
    expect(() => sanitizeRunFilename("..\\evil.bat")).toThrow(/path/i);
    expect(() => sanitizeRunFilename("notes.txt")).toThrow(/Supported files/);
    expect(sanitizeRunArgs(" /S ")).toBe("/S");
    expect(() => sanitizeRunArgs("a\nb")).toThrow(/single line/);
    expect(parseRunFileSilent(undefined, true)).toBe(true);
    expect(parseRunFileSilent("false", true)).toBe(false);
  });

  it("builds the documented commands for each extension", () => {
    const bat = buildRunFileCommand("a.bat", "C:\\Temp\\DarkHelpDesk-Run-1\\a.bat", "/S", true);
    expect(bat).toContain("cmd.exe /c");
    expect(bat).toContain("/S");

    const ps1 = buildRunFileCommand("a.ps1", "C:\\Temp\\a.ps1", "-Flag 1", true);
    expect(ps1).toContain("powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File");

    const py = buildRunFileCommand("a.py", "C:\\Temp\\a.py", "", true);
    expect(py).toContain("python3");
    expect(py).toContain("Get-Command");

    const msiSilent = buildRunFileCommand("a.msi", "C:\\Temp\\a.msi", "", true);
    expect(msiSilent).toContain("msiexec.exe /i");
    expect(msiSilent).toContain("/qn");
    expect(msiSilent).toContain("/norestart");

    const msiVisible = buildRunFileCommand("a.msi", "C:\\Temp\\a.msi", "", false);
    expect(msiVisible).toContain("/qb");

    const exe = buildRunFileCommand("a.exe", "C:\\Temp\\a.exe", "/quiet", true);
    expect(exe).toContain("/quiet");
  });

  it("uses a unique temp directory and always unregisters the one-shot task", () => {
    expect(runFileWorkDir("C:\\Users\\me\\AppData\\Local\\Temp", "abc123")).toBe(
      "C:\\Users\\me\\AppData\\Local\\Temp\\DarkHelpDesk-Run-abc123",
    );
    const visible = silentRunFileScript({
      workDir: "C:\\Temp\\DarkHelpDesk-Run-1",
      filename: "tool.exe",
      args: "/S",
      silent: false,
      taskName: "DarkHelpDesk-Run-1",
    });
    expect(visible).toContain("-RunLevel Highest");
    expect(visible).toContain("Unregister-ScheduledTask");
    const cleanup = runFileCleanupScript("C:\\Temp\\DarkHelpDesk-Run-1", "DarkHelpDesk-Run-1");
    expect(cleanup).toContain("Remove-Item -Recurse -Force");
    expect(cleanup).toContain("DarkHelpDesk-Run-1");
  });

  it("rejects invalid run-file uploads before SSH", async () => {
    const { app } = await makeTempEnv();
    const created = await request(app).post("/api/hosts").send(sampleHost);
    const id = created.body.host.id as string;

    const missing = await request(app)
      .post(`/api/hosts/${id}/run-file`)
      .query({ filename: "" })
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.from("echo hi"));
    expect(missing.status).toBe(400);

    const traversal = await request(app)
      .post(`/api/hosts/${id}/run-file`)
      .query({ filename: "../x.bat" })
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.from("echo hi"));
    expect(traversal.status).toBe(400);

    const badExt = await request(app)
      .post(`/api/hosts/${id}/run-file?filename=notes.txt`)
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.from("hello"));
    expect(badExt.status).toBe(400);
  });
});

describe("LAN tunnel preview Duplex sockets without setTimeout", () => {
  it("proxies preview HTTP when the SSH forward stream has no setTimeout", async () => {
    const html = "<html><head></head><body>ok</body></html>";
    const target = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    const targetListenPort = await listen(target);

    vi.mocked(openForward).mockImplementation(async () => {
      const socket = net.connect({ host: "127.0.0.1", port: targetListenPort });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      });
      const duplex = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          socket.write(chunk, cb);
        },
        final(cb) {
          socket.end();
          cb();
        },
        destroy(err, cb) {
          socket.destroy();
          cb(err);
        },
      });
      socket.on("data", (chunk) => duplex.push(chunk));
      socket.on("end", () => duplex.push(null));
      socket.on("error", (err) => duplex.destroy(err));
      expect(typeof (duplex as Duplex & { setTimeout?: unknown }).setTimeout).not.toBe("function");
      return duplex as never;
    });

    const tunnels = {
      getLive: (id: string) =>
        id === "tun-duplex"
          ? {
              id: "tun-duplex",
              targetIp: "10.0.0.1",
              targetPort: 80,
              conn: {},
            }
          : undefined,
      touchById: () => undefined,
      beginForward: () => true,
      endForward: () => undefined,
      ensureConn: async () => ({}),
      reconnect: async () => ({}),
    } as unknown as TunnelManager;

    const preview = http.createServer((req, res) => {
      (req as typeof req & { originalUrl?: string }).originalUrl = req.url ?? "/";
      void proxyPreviewHttp(tunnels, "tun-duplex", req, res);
    });
    const previewPort = await listen(preview);

    const response = await fetch(`http://127.0.0.1:${previewPort}/api/tunnels/tun-duplex/preview/`);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain("ok");
    expect(body).toContain('<base href="/api/tunnels/tun-duplex/preview/">');
  });
});

describe("Silent and Run This UI copy", () => {
  it("adds Silent ON/OFF and Run This without friend PC wording", async () => {
    const layout = await fs.readFile(path.join(process.cwd(), "client/src/components/Layout.tsx"), "utf8");
    const term = await fs.readFile(path.join(process.cwd(), "client/src/components/TerminalPane.tsx"), "utf8");
    expect(layout).toContain("Silent ON");
    expect(layout).toContain("Silent OFF");
    expect(layout).toContain("Low-Data OFF");
    expect(layout).toContain("zero popups");
    expect(term).toContain("Run This");
    expect(term).toContain("Optional args, e.g. /S or /qn");
    expect(term).toContain("Silent (Zero Popups)");
    expect(layout).not.toContain("friend PC");
    expect(term).not.toContain("friend PC");
  });

  it("labels the Fleet Fix button from silentMode and opens a resizable live-output panel", async () => {
    const fleet = await fs.readFile(path.join(process.cwd(), "client/src/pages/FleetPage.tsx"), "utf8");
    const drawer = await fs.readFile(path.join(process.cwd(), "client/src/components/ActionDrawer.tsx"), "utf8");
    const css = await fs.readFile(path.join(process.cwd(), "client/src/index.css"), "utf8");
    expect(fleet).toContain('silentMode ? "Silent Fix" : "Visible Fix"');
    expect(fleet).toContain("btn-fix");
    expect(css).toContain(".btn-fix");
    expect(drawer).toContain("Keep open");
    expect(drawer).toContain("Auto-close (10s)");
    expect(drawer).toContain("Resize live output panel");
    expect(drawer).toContain("Live action output");
    expect(clampActionOutputWidth(100)).toBe(320);
    expect(clampActionOutputWidth(900)).toBe(760);
    expect(clampActionOutputWidth(480)).toBe(480);
    expect(fleet).not.toContain("friend PC");
    expect(drawer).not.toContain("friend PC");
  });
});
