import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../client/src/appVersion.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("v1.24.19 LAN tunnel router preview", () => {
  it("bumps the app to 1.24.19 and keeps the SSH write side open for preview", async () => {
    expect(APP_VERSION).toBe("1.24.30");
    const proxy = await readFile(path.join(root, "server/src/remote/proxy.ts"), "utf8");
    expect(proxy).toContain("holdUpstreamOpen");
    expect(proxy).toContain("request-sent");
    expect(proxy).toContain("dhd_session");
    const page = await readFile(path.join(root, "client/src/pages/TunnelPage.tsx"), "utf8");
    expect(page).toContain("Open tunnel port");
  });
});
