import { isProtectedProcess, normalizeProcessName } from "./guard.js";
import { KILL_MARKER, PROCESS_JSON_MARKER } from "./script.js";

export type ImpactLevel = "high" | "medium" | "low";

export interface ProcessInfo {
  pid: number;
  ppid: number;
  name: string;
  /** Normalized full path to the executable, or null when Windows restricts it. */
  path: string | null;
  /** Parent folder of `path`, used by "Show in Files". */
  folder: string | null;
  pathLabel: string;
  sessionId: number;
  /** Percent of total machine CPU (all logical cores), like Task Manager. */
  cpuPercent: number | null;
  ramMb: number;
  /** null when the PC has no GPU Engine counters. */
  gpuPercent: number | null;
  ioBytesPerSec: number | null;
  impact: ImpactLevel;
  /** Core Windows / background noise hidden by "User Apps Only". */
  isSystem: boolean;
  /** Blocked from Kill on both frontend and backend. */
  isProtected: boolean;
}

export interface ProcessSnapshot {
  processes: ProcessInfo[];
  gpuAvailable: boolean;
  cores: number;
  sampledAt: string;
}

export const PROTECTED_PATH_LABEL = "System / Protected";

const BACKGROUND_NAMES = new Set([
  "registry",
  "memory compression",
  "secure system",
  "svchost",
  "dwm",
  "fontdrvhost",
  "conhost",
  "runtimebroker",
  "sihost",
  "ctfmon",
  "taskhostw",
  "dllhost",
  "wmiprvse",
  "audiodg",
  "spoolsv",
  "searchindexer",
  "searchhost",
  "searchapp",
  "startmenuexperiencehost",
  "shellexperiencehost",
  "textinputhost",
  "lockapp",
  "smartscreen",
  "securityhealthservice",
  "securityhealthsystray",
  "msmpeng",
  "nissrv",
  "mpdefendercoreservice",
  "wudfhost",
  "dashost",
  "lsaiso",
  "wlanext",
  "unsecapp",
  "applicationframehost",
  "systemsettings",
  "widgets",
  "widgetservice",
  "phoneexperiencehost",
  "crossdeviceresume",
]);

/**
 * Turns the various forms Windows reports image paths in (NT object paths,
 * \SystemRoot\, %SystemRoot%, forward slashes, lowercase drive letters) into a
 * plain `C:\...` path, or null when no usable DOS path is available.
 */
export function normalizeExecutablePath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim().replace(/^"+|"+$/g, "").replace(/\//g, "\\");
  if (!value) return null;
  value = value.replace(/^\\\\\?\\/, "").replace(/^\\\?\?\\/, "");
  value = value.replace(/^\\SystemRoot\\/i, "C:\\Windows\\").replace(/^%SystemRoot%\\/i, "C:\\Windows\\").replace(/^%windir%\\/i, "C:\\Windows\\");
  if (/^system32\\/i.test(value)) value = `C:\\Windows\\${value}`;
  if (!/^[A-Za-z]:\\/.test(value)) return null;
  value = value[0].toUpperCase() + value.slice(1).replace(/\\{2,}/g, "\\");
  return value;
}

export function parentFolder(path: string | null): string | null {
  if (!path) return null;
  const index = path.lastIndexOf("\\");
  if (index < 0) return null;
  if (index <= 2) return `${path.slice(0, 2)}\\`;
  return path.slice(0, index);
}

function finiteOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : null;
}

export function normalizeCpuPercent(value: unknown): number | null {
  const num = finiteOrNull(value);
  if (num === null) return null;
  return Math.round(Math.min(100, Math.max(0, num)) * 10) / 10;
}

export function normalizeGpuPercent(value: unknown, gpuAvailable: boolean): number | null {
  if (!gpuAvailable) return null;
  const num = finiteOrNull(value);
  if (num === null) return 0;
  return Math.round(Math.min(100, Math.max(0, num)) * 10) / 10;
}

export function bytesToMb(value: unknown): number {
  const num = finiteOrNull(value);
  if (num === null || num < 0) return 0;
  return Math.round((num / (1024 * 1024)) * 10) / 10;
}

export function classifyImpact(cpu: number | null, gpu: number | null, ioBytesPerSec: number | null): ImpactLevel {
  const c = cpu ?? 0;
  const g = gpu ?? 0;
  const ioMb = (ioBytesPerSec ?? 0) / (1024 * 1024);
  if (c >= 25 || g >= 40 || ioMb >= 20) return "high";
  if (c >= 5 || g >= 10 || ioMb >= 1) return "medium";
  return "low";
}

export function isBackgroundProcess(name: string, path: string | null, sessionId: number, pid: number): boolean {
  if (isProtectedProcess(name, pid)) return true;
  if (sessionId === 0) return true;
  if (!path) return true;
  if (/^[A-Z]:\\Windows\\/i.test(path)) return true;
  return BACKGROUND_NAMES.has(normalizeProcessName(name));
}

interface RawProcess {
  pid?: unknown;
  ppid?: unknown;
  name?: unknown;
  path?: unknown;
  session?: unknown;
  cpu?: unknown;
  ws?: unknown;
  io?: unknown;
  gpu?: unknown;
}

export function normalizeProcess(raw: RawProcess, gpuAvailable: boolean): ProcessInfo | null {
  const pid = finiteOrNull(raw.pid);
  if (pid === null || !Number.isInteger(pid) || pid < 0) return null;
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : pid === 0 ? "System Idle Process" : `PID ${pid}`;
  const path = normalizeExecutablePath(typeof raw.path === "string" ? raw.path : null);
  const sessionId = finiteOrNull(raw.session) ?? 0;
  const cpuPercent = normalizeCpuPercent(raw.cpu);
  const gpuPercent = normalizeGpuPercent(raw.gpu, gpuAvailable);
  const io = finiteOrNull(raw.io);
  const ioBytesPerSec = io === null ? null : Math.max(0, Math.round(io));
  return {
    pid,
    ppid: finiteOrNull(raw.ppid) ?? 0,
    name,
    path,
    folder: parentFolder(path),
    pathLabel: path ?? PROTECTED_PATH_LABEL,
    sessionId,
    cpuPercent,
    ramMb: bytesToMb(raw.ws),
    gpuPercent,
    ioBytesPerSec,
    // PID 0's "CPU" is idle time, not load.
    impact: pid === 0 ? "low" : classifyImpact(cpuPercent, gpuPercent, ioBytesPerSec),
    isSystem: isBackgroundProcess(name, path, sessionId, pid),
    isProtected: isProtectedProcess(name, pid),
  };
}

export class ProcessParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProcessParseError";
  }
}

export function parseProcessOutput(stdout: string, now = new Date()): ProcessSnapshot {
  const line = stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(PROCESS_JSON_MARKER));
  if (!line) throw new ProcessParseError("Process query returned no data");
  let payload: { cores?: unknown; gpuAvailable?: unknown; processes?: unknown };
  try {
    payload = JSON.parse(line.slice(PROCESS_JSON_MARKER.length)) as typeof payload;
  } catch {
    throw new ProcessParseError("Process query returned malformed JSON");
  }
  const gpuAvailable = payload.gpuAvailable === true;
  const rawList = Array.isArray(payload.processes) ? payload.processes : payload.processes && typeof payload.processes === "object" ? [payload.processes] : [];
  const processes = (rawList as RawProcess[])
    .map((raw) => normalizeProcess(raw, gpuAvailable))
    .filter((proc): proc is ProcessInfo => proc !== null)
    .sort((a, b) => (b.cpuPercent ?? 0) - (a.cpuPercent ?? 0) || b.ramMb - a.ramMb);
  const cores = finiteOrNull(payload.cores);
  return {
    processes,
    gpuAvailable,
    cores: cores && cores > 0 ? cores : 1,
    sampledAt: now.toISOString(),
  };
}

export type KillOutcome =
  | { status: "ok"; killed: number }
  | { status: "notfound" }
  | { status: "mismatch"; actualName: string }
  | { status: "blocked"; reason: string }
  | { status: "failed"; reason: string };

export function parseKillOutput(stdout: string): KillOutcome {
  const line = stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(KILL_MARKER));
  if (!line) return { status: "failed", reason: stdout.trim() || "Kill command returned no result" };
  const [kind, ...rest] = line.slice(KILL_MARKER.length).split("|");
  const detail = rest.join("|").trim();
  switch (kind) {
    case "OK":
      return { status: "ok", killed: Number(detail) || 1 };
    case "NOTFOUND":
      return { status: "notfound" };
    case "MISMATCH":
      return { status: "mismatch", actualName: detail };
    case "BLOCKED":
      return { status: "blocked", reason: detail };
    default:
      return { status: "failed", reason: detail || "Kill failed" };
  }
}
