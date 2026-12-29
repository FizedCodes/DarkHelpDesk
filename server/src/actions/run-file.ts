import path from "node:path";
import { JobStore } from "../jobs.js";
import { formatBanner, formatLiveLine } from "../logs/format.js";
import { LiveLog } from "../logs/live.js";
import { withSftp, sftpMkdir, sftpWriteFile } from "../remote/sftp.js";
import { execCommand, execStream, powershellCommand, powershellWatchdogMs, type SshGateway } from "../ssh/client.js";
import type { FriendHost, JobRecord } from "../types.js";

export const RUN_FILE_MAX_BYTES = 50 * 1024 * 1024;
export const RUN_FILE_TIMEOUT_MS = 8 * 60_000;
export const RUN_FILE_EXTENSIONS = [".bat", ".cmd", ".ps1", ".py", ".exe", ".msi"] as const;
export type RunFileExtension = (typeof RUN_FILE_EXTENSIONS)[number];

const INVALID_NAME = /[<>:"|?*\u0000-\u001f]/;

export interface RunFileRequest {
  filename: string;
  args: string;
  silent: boolean;
  data: Buffer;
}

export function sanitizeRunFilename(input: string): string {
  const raw = String(input ?? "").trim();
  if (!raw) {
    throw Object.assign(new Error("Filename is required"), { status: 400 });
  }
  if (raw.includes("\0") || raw.includes("..") || raw.includes("/") || raw.includes("\\") || raw.includes(":")) {
    throw Object.assign(new Error("Filename must not contain a path"), { status: 400 });
  }
  const base = path.win32.basename(raw.replace(/\//g, "\\"));
  if (!base || base === "." || base === ".." || INVALID_NAME.test(base)) {
    throw Object.assign(new Error("Invalid filename"), { status: 400 });
  }
  const ext = path.win32.extname(base).toLowerCase();
  if (!RUN_FILE_EXTENSIONS.includes(ext as RunFileExtension)) {
    throw Object.assign(new Error("Supported files: .bat, .cmd, .ps1, .py, .exe, .msi"), { status: 400 });
  }
  return base;
}

export function sanitizeRunArgs(input: unknown): string {
  if (input == null || input === "") return "";
  const args = String(input);
  if (args.length > 500) {
    throw Object.assign(new Error("Arguments are too long"), { status: 400 });
  }
  if (/[\r\n\0]/.test(args)) {
    throw Object.assign(new Error("Arguments must be a single line"), { status: 400 });
  }
  return args.trim();
}

export function runFileExtension(filename: string): RunFileExtension {
  return path.win32.extname(filename).toLowerCase() as RunFileExtension;
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function buildRunFileCommand(filename: string, remotePath: string, args: string, silent: boolean): string {
  const ext = runFileExtension(filename);
  const quotedPath = psQuote(remotePath);
  const extra = args ? ` ${args}` : "";
  if (ext === ".bat" || ext === ".cmd") {
    return `& cmd.exe /c ('"' + ${quotedPath} + '"' + ${psQuote(extra)})`;
  }
  if (ext === ".ps1") {
    return `& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${quotedPath}${extra ? ` ${args}` : ""}`;
  }
  if (ext === ".py") {
    return `
$py = $null
foreach ($name in @('py', 'python', 'python3')) {
  $found = Get-Command $name -ErrorAction SilentlyContinue
  if ($found) { $py = $found.Source; break }
}
if (-not $py) { throw 'Python was not found in PATH (tried py, python, python3)' }
& $py ${quotedPath}${extra ? ` ${args}` : ""}
`.trim();
  }
  if (ext === ".msi") {
    const ui = silent ? "/qn" : "/qb";
    return `& msiexec.exe /i ${quotedPath} ${ui} /norestart${extra ? ` ${args}` : ""}`;
  }
  return `& ${quotedPath}${extra ? ` ${args}` : ""}`;
}

export function runFileWorkDir(tempRoot: string, id: string): string {
  const root = tempRoot.replace(/[\\/]+$/, "");
  return `${root}\\DarkHelpDesk-Run-${id}`;
}

export function silentRunFileScript(opts: {
  workDir: string;
  filename: string;
  args: string;
  silent: boolean;
  taskName: string;
}): string {
  const remotePath = `${opts.workDir}\\${opts.filename}`;
  const ext = runFileExtension(opts.filename);
  const command = buildRunFileCommand(opts.filename, remotePath, opts.args, opts.silent);
  const visibleExe = ext === ".exe" && !opts.silent;
  if (visibleExe) {
    return visibleExeTaskScript(opts.workDir, remotePath, opts.args, opts.taskName);
  }
  return `
$ErrorActionPreference = 'Continue'
$dir = ${psQuote(opts.workDir)}
$file = ${psQuote(remotePath)}
if (-not (Test-Path $file)) { throw "Uploaded file is missing: $file" }
Write-Output ("Running " + $file)
${command}
$code = $LASTEXITCODE
if ($null -eq $code) { $code = 0 }
Write-Output ("Exit code: " + $code)
exit $code
`.trim();
}

function visibleExeTaskScript(workDir: string, remotePath: string, args: string, taskName: string): string {
  const argLine = args ? ` ${args}` : "";
  return `
$ErrorActionPreference = 'Stop'
$taskName = ${psQuote(taskName)}
$dir = ${psQuote(workDir)}
$exe = ${psQuote(remotePath)}
$out = Join-Path $dir 'stdout.txt'
$err = Join-Path $dir 'stderr.txt'
$cmd = Join-Path $dir 'run-exe.cmd'
@"
@echo off
"$exe"${argLine} > "%~dp0stdout.txt" 2> "%~dp0stderr.txt"
echo %ERRORLEVEL%> "%~dp0exitcode.txt"
"@ | Set-Content -Path $cmd -Encoding ASCII
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/c "' + $cmd + '"')
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
$deadline = (Get-Date).AddMinutes(8)
do {
  $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if (-not $task) { break }
  if ($task.State -ne 'Running' -and $task.State -ne 'Queued') { break }
  Start-Sleep -Seconds 1
} while ((Get-Date) -lt $deadline)
if (Test-Path $out) { Get-Content -Path $out -ErrorAction SilentlyContinue }
if (Test-Path $err) { Get-Content -Path $err -ErrorAction SilentlyContinue | ForEach-Object { Write-Output ("stderr: " + $_) } }
$code = 0
if (Test-Path (Join-Path $dir 'exitcode.txt')) {
  $parsed = 0
  if ([int]::TryParse(((Get-Content (Join-Path $dir 'exitcode.txt') -Raw).Trim()), [ref]$parsed)) { $code = $parsed }
}
Write-Output ("Exit code: " + $code)
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
exit $code
`.trim();
}

export function runFileCleanupScript(workDir: string, taskName: string): string {
  return `
$ErrorActionPreference = 'Continue'
Stop-ScheduledTask -TaskName ${psQuote(taskName)} -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName ${psQuote(taskName)} -Confirm:$false -ErrorAction SilentlyContinue
schtasks.exe /Delete /TN ${psQuote(taskName)} /F 2>$null | Out-Null
if (Test-Path ${psQuote(workDir)}) {
  Remove-Item -Recurse -Force ${psQuote(workDir)} -ErrorAction SilentlyContinue
}
`.trim();
}

export function parseRunFileSilent(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || value === "") return fallback;
  if (value === true || value === "true" || value === "1" || value === 1) return true;
  if (value === false || value === "false" || value === "0" || value === 0) return false;
  return fallback;
}

async function readRequestBuffer(req: AsyncIterable<Buffer | string>, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error(`File is larger than ${maxBytes} bytes`), { status: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readRunFileUpload(
  req: {
    headers: Record<string, unknown>;
    query: Record<string, unknown>;
    body?: unknown;
  } & AsyncIterable<Buffer | string>,
  defaultSilent: boolean,
): Promise<RunFileRequest> {
  const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
  let filename = typeof req.query.filename === "string" ? req.query.filename : "";
  let args = req.query.args;
  let silentRaw: unknown = req.query.silent;
  let data: Buffer;

  if (contentType.includes("application/json")) {
    const raw = await readRequestBuffer(req, Math.ceil(RUN_FILE_MAX_BYTES * 1.4) + 4096);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    } catch {
      throw Object.assign(new Error("Invalid JSON body"), { status: 400 });
    }
    filename = typeof parsed.filename === "string" ? parsed.filename : filename;
    args = parsed.args ?? args;
    silentRaw = parsed.silent ?? silentRaw;
    const b64 = typeof parsed.contentBase64 === "string" ? parsed.contentBase64 : typeof parsed.content === "string" ? parsed.content : "";
    if (!b64) {
      throw Object.assign(new Error("JSON upload requires contentBase64"), { status: 400 });
    }
    data = Buffer.from(b64, "base64");
  } else if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) && "filename" in (req.body as object)) {
    const parsed = req.body as Record<string, unknown>;
    filename = typeof parsed.filename === "string" ? parsed.filename : filename;
    args = parsed.args ?? args;
    silentRaw = parsed.silent ?? silentRaw;
    const b64 = typeof parsed.contentBase64 === "string" ? parsed.contentBase64 : "";
    data = Buffer.from(b64, "base64");
  } else {
    data = await readRequestBuffer(req, RUN_FILE_MAX_BYTES);
  }

  if (data.length === 0) {
    throw Object.assign(new Error("Uploaded file is empty"), { status: 400 });
  }
  if (data.length > RUN_FILE_MAX_BYTES) {
    throw Object.assign(new Error(`File is larger than ${RUN_FILE_MAX_BYTES} bytes`), { status: 413 });
  }

  return {
    filename: sanitizeRunFilename(filename),
    args: sanitizeRunArgs(args),
    silent: parseRunFileSilent(silentRaw, defaultSilent),
    data,
  };
}

export function startRunFile(
  host: FriendHost,
  upload: RunFileRequest,
  jobs: JobStore,
  liveLog: LiveLog,
  ssh: SshGateway,
): { job: JobRecord; done: Promise<JobRecord> } {
  const job = jobs.create("run-file", host);
  const done = executeRunFile(job, host, upload, jobs, liveLog, ssh);
  return { job, done };
}

async function executeRunFile(
  job: JobRecord,
  host: FriendHost,
  upload: RunFileRequest,
  jobs: JobStore,
  liveLog: LiveLog,
  ssh: SshGateway,
): Promise<JobRecord> {
  const started = Date.now();
  const shortId = job.id.replace(/-/g, "").slice(0, 10);
  const taskName = `DarkHelpDesk-Run-${shortId}`;
  let workDir = "";
  const stdout: string[] = [];
  const stderr: string[] = [];

  const emit = async (message: string) => {
    const line = formatLiveLine(host, message);
    jobs.append(job.id, line);
    await liveLog.append(line);
  };

  const cleanupRemote = async () => {
    if (!workDir) return;
    const script = runFileCleanupScript(workDir, taskName);
    try {
      await ssh.withSsh(host, async (conn) => {
        await execCommand(conn, powershellCommand(script, { watchdogMs: 30_000 }), { timeoutMs: 30_000, priority: true });
      }, { priority: true });
    } catch {
      try {
        await ssh.withSsh(host, async (conn) => {
          await execCommand(conn, powershellCommand(script, { watchdogMs: 30_000 }), { timeoutMs: 30_000, priority: true });
        }, { priority: true });
      } catch {
        await emit("Remote temp cleanup retry failed");
      }
    }
  };

  await liveLog.append(formatBanner("START", "RUN", host));
  await emit(`Run This: ${upload.filename}${upload.args ? ` ${upload.args}` : ""} (${upload.silent ? "silent" : "visible"})`);

  try {
    let exitCode: number | null = null;
    await ssh.withSsh(host, async (conn) => {
      await emit(`Connected via ${ssh.pathLabel()}`);
      const tempOut = await execCommand(conn, powershellCommand("Write-Output $env:TEMP"), { timeoutMs: 20_000 });
      const tempRoot = tempOut.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "";
      if (!tempRoot || !/^[A-Za-z]:\\/.test(tempRoot)) {
        throw new Error("Unable to resolve remote TEMP directory");
      }
      workDir = runFileWorkDir(tempRoot, shortId);
      const remotePath = `${workDir}\\${upload.filename}`;
      await execCommand(
        conn,
        powershellCommand(`New-Item -ItemType Directory -Force -Path ${psQuote(workDir)} | Out-Null`),
        { timeoutMs: 20_000 },
      );
      await withSftp(conn, async (sftp) => {
        try {
          await sftpMkdir(sftp, workDir);
        } catch {
          // Directory may already exist from the PowerShell create.
        }
        await sftpWriteFile(sftp, remotePath, upload.data);
      });
      await emit(`Uploaded ${upload.filename} (${upload.data.length} bytes)`);
      const script = silentRunFileScript({
        workDir,
        filename: upload.filename,
        args: upload.args,
        silent: upload.silent,
        taskName,
      });
      const result = await execStream(
        conn,
        powershellCommand(script, { watchdogMs: powershellWatchdogMs(RUN_FILE_TIMEOUT_MS) }),
        (line, stream) => {
          if (stream === "stderr") stderr.push(line);
          else stdout.push(line);
          const text = stream === "stderr" ? `stderr: ${line}` : line;
          const formatted = formatLiveLine(host, text);
          jobs.append(job.id, formatted);
          void liveLog.append(formatted);
        },
        { timeoutMs: RUN_FILE_TIMEOUT_MS, priority: true },
      );
      exitCode = result.code;
      const reported = [...stdout].reverse().find((line) => /^Exit code:\s*-?\d+/.test(line));
      if (reported) {
        const parsed = Number(reported.replace(/^Exit code:\s*/, ""));
        if (Number.isFinite(parsed)) exitCode = parsed;
      }
    }, { priority: true });

    const durationMs = Date.now() - started;
    const ok = exitCode === 0 || exitCode === null;
    jobs.patch(job.id, {
      result: {
        ok,
        exitCode,
        stdout: stdout.join("\n"),
        stderr: stderr.join("\n"),
        durationMs,
        silent: upload.silent,
        filename: upload.filename,
      },
    });
    await emit(`Run This finished exit=${exitCode ?? "null"} durationMs=${durationMs}`);
    await liveLog.append(formatBanner("END", "RUN", host));
    return jobs.finish(job.id, ok ? "succeeded" : "failed", ok ? null : `Exit code ${exitCode}`)!;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const durationMs = Date.now() - started;
    jobs.patch(job.id, {
      result: {
        ok: false,
        exitCode: null,
        stdout: stdout.join("\n"),
        stderr: stderr.join("\n"),
        durationMs,
        silent: upload.silent,
        filename: upload.filename,
      },
    });
    await emit(`Run This failed: ${message}`);
    await liveLog.append(formatBanner("END", "RUN", host));
    return jobs.finish(job.id, "failed", message)!;
  } finally {
    await cleanupRemote();
    if (workDir) await emit(`Cleaned up ${workDir}`);
  }
}
