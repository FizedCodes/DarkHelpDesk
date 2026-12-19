import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { z } from "zod";
import type { EnvConfig } from "./types.js";

const envSchema = z.object({
  BIND_HOST: z.string().min(1).default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3844),
  LOG_ROOT: z.string().min(1).default("./data/logs"),
  CONFIG_PATH: z.string().min(1).default("./config/hosts.json"),
  DASHBOARD_PATH: z.string().min(1).default("./config/dashboard.json"),
  DASHBOARD_PIN: z.string().default(""),
  SESSION_SECRET: z.string().default(""),
  PROBE_INTERVAL_MS: z.coerce.number().int().min(2000).max(300000).default(15000),
  PROBE_TIMEOUT_MS: z.coerce.number().int().min(200).max(30000).default(2000),
});

export function projectRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/server/*.js -> repo root; server/src/*.ts -> repo root
  if (here.endsWith(`${path.sep}dist${path.sep}server`) || here.endsWith("/dist/server")) {
    return path.resolve(here, "../..");
  }
  if (here.endsWith(`${path.sep}server${path.sep}src`) || here.endsWith("/server/src")) {
    return path.resolve(here, "../..");
  }
  return process.cwd();
}

export function loadEnv(overrides: Partial<EnvConfig> = {}, envFile?: string): EnvConfig {
  const root = projectRoot();
  const dotenvPath = envFile ?? path.join(root, ".env");
  if (fs.existsSync(dotenvPath)) {
    dotenv.config({ path: dotenvPath });
  }

  const parsed = envSchema.parse({
    BIND_HOST: process.env.BIND_HOST,
    PORT: process.env.PORT,
    LOG_ROOT: process.env.LOG_ROOT,
    CONFIG_PATH: process.env.CONFIG_PATH,
    DASHBOARD_PATH: process.env.DASHBOARD_PATH,
    DASHBOARD_PIN: process.env.DASHBOARD_PIN,
    SESSION_SECRET: process.env.SESSION_SECRET,
    PROBE_INTERVAL_MS: process.env.PROBE_INTERVAL_MS,
    PROBE_TIMEOUT_MS: process.env.PROBE_TIMEOUT_MS,
  });

  const dashboardPin = overrides.dashboardPin ?? parsed.DASHBOARD_PIN;
  const sessionSecret =
    overrides.sessionSecret ??
    (parsed.SESSION_SECRET || (dashboardPin ? crypto.randomBytes(32).toString("hex") : "darkhelpdesk-dev"));

  const logRoot = path.resolve(root, overrides.logRoot ?? parsed.LOG_ROOT);
  const configPath = path.resolve(root, overrides.configPath ?? parsed.CONFIG_PATH);
  const dashboardPath = path.resolve(
    root,
    overrides.dashboardPath ?? parsed.DASHBOARD_PATH ?? path.join(path.dirname(configPath), "dashboard.json"),
  );
  const clientDist = overrides.clientDist ?? path.join(root, "dist/client");

  return {
    bindHost: overrides.bindHost ?? parsed.BIND_HOST,
    port: overrides.port ?? parsed.PORT,
    logRoot,
    configPath,
    dashboardPath,
    dashboardPin,
    sessionSecret,
    probeIntervalMs: overrides.probeIntervalMs ?? parsed.PROBE_INTERVAL_MS,
    probeTimeoutMs: overrides.probeTimeoutMs ?? parsed.PROBE_TIMEOUT_MS,
    clientDist,
  };
}
