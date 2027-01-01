import fs from "node:fs";
import path from "node:path";

export const SERVER_LOG_MAX_BYTES = 5_000_000;
export const SERVER_LOG_HEARTBEAT_MS = 60_000;
export const SERVER_LOG_FILE_NAME = "darkhelpdesk-server.log";

type StdioHandle = { setBlocking?: (blocking: boolean) => void };

export function serverLogPath(cwd = process.cwd(), fileName = SERVER_LOG_FILE_NAME): string {
  return path.join(cwd, "logs", fileName);
}

export function enableUnbufferedStdio(
  streams: Array<NodeJS.WriteStream | undefined> = [process.stdout, process.stderr],
): void {
  for (const stream of streams) {
    const handle = (stream as (NodeJS.WriteStream & { _handle?: StdioHandle }) | undefined)?._handle;
    try {
      handle?.setBlocking?.(true);
    } catch {
      // Some hosts do not expose a mutable stdio handle.
    }
  }
}

export class DurableServerLog {
  private fd: number | null = null;
  private lastSize = 0;

  constructor(
    readonly filePath: string,
    private readonly maxBytes = SERVER_LOG_MAX_BYTES,
  ) {}

  append(line: string): void {
    const text = line.endsWith("\n") ? line : `${line}\n`;
    this.reopenIfNeeded();
    this.rotateIfNeeded();
    this.write(text);
  }

  close(): void {
    if (this.fd == null) return;
    try {
      fs.fsyncSync(this.fd);
    } catch {
      // Ignore flush errors on shutdown.
    }
    try {
      fs.closeSync(this.fd);
    } catch {
      // Ignore close errors.
    }
    this.fd = null;
  }

  private write(text: string): void {
    if (this.fd == null) this.reopen();
    if (this.fd == null) return;
    try {
      fs.writeSync(this.fd, text);
      fs.fsyncSync(this.fd);
      this.lastSize += Buffer.byteLength(text);
    } catch {
      this.close();
      this.reopen();
      if (this.fd == null) return;
      try {
        fs.writeSync(this.fd, text);
        fs.fsyncSync(this.fd);
        this.lastSize += Buffer.byteLength(text);
      } catch {
        // Keep the process alive even if the log file cannot be written.
      }
    }
  }

  private reopenIfNeeded(): void {
    try {
      const stat = fs.statSync(this.filePath);
      if (this.fd == null || stat.size < this.lastSize) this.reopen();
    } catch {
      this.reopen();
    }
  }

  private rotateIfNeeded(): void {
    try {
      const stat = fs.statSync(this.filePath);
      if (stat.size < this.maxBytes) return;
      this.close();
      const rotated = `${this.filePath}.1`;
      fs.rmSync(rotated, { force: true });
      fs.renameSync(this.filePath, rotated);
      this.reopen();
    } catch {
      this.reopen();
    }
  }

  private reopen(): void {
    this.close();
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      this.fd = fs.openSync(this.filePath, "a");
      this.lastSize = fs.fstatSync(this.fd).size;
    } catch {
      this.fd = null;
      this.lastSize = 0;
    }
  }
}

export interface ServerLoggingHandle {
  log: DurableServerLog;
  stop: () => void;
}

let installed: ServerLoggingHandle | null = null;

export function installServerLogging(options: {
  cwd?: string;
  filePath?: string;
  heartbeatMs?: number;
  wrapConsole?: boolean;
} = {}): ServerLoggingHandle {
  if (installed) return installed;
  enableUnbufferedStdio();
  const filePath = options.filePath ?? serverLogPath(options.cwd ?? process.cwd());
  const log = new DurableServerLog(filePath);
  const startedAt = Date.now();

  const write = (level: string, args: unknown[]) => {
    const joined = args.map(formatLogArg).join(" ");
    if (isDotenvStartupLine(joined)) level = "info";
    const text = `[${new Date().toISOString()}] ${level} ${joined}`;
    log.append(text);
    const stream = level === "error" || level === "warn" ? process.stderr : process.stdout;
    try {
      stream.write(`${text}\n`);
    } catch {
      // Redirected stdout can break independently of the durable file.
    }
  };

  if (options.wrapConsole !== false) {
    console.log = (...args: unknown[]) => write("info", args);
    console.info = (...args: unknown[]) => write("info", args);
    console.warn = (...args: unknown[]) => write("warn", args);
    console.error = (...args: unknown[]) => write("error", args);
  }

  const heartbeatMs = options.heartbeatMs ?? SERVER_LOG_HEARTBEAT_MS;
  const timer =
    heartbeatMs > 0
      ? setInterval(() => {
          write("info", [`[server] alive pid=${process.pid} uptimeMs=${Date.now() - startedAt}`]);
        }, heartbeatMs)
      : null;
  timer?.unref?.();

  const onStdioError = () => {
    log.append(`[${new Date().toISOString()}] warn [server] stdio stream error; durable log remains open`);
  };
  process.stdout.on("error", onStdioError);
  process.stderr.on("error", onStdioError);

  installed = {
    log,
    stop: () => {
      if (timer) clearInterval(timer);
      process.stdout.off("error", onStdioError);
      process.stderr.off("error", onStdioError);
      log.close();
      installed = null;
    },
  };
  write("info", [`[server] logging started file=${filePath}`]);
  return installed;
}

export function isDotenvStartupLine(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.includes("injected env") || trimmed.includes("[dotenv");
}

function formatLogArg(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack || value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
