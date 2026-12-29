import crypto from "node:crypto";
import type { Client, SFTPWrapper } from "ssh2";
import { DHD_SCRIPT_DIR_NAME } from "./reaper.js";

export const POWERSHELL_FILE_PREFIX =
  "powershell.exe -NoProfile -NonInteractive -InputFormat None -ExecutionPolicy Bypass -File ";

export interface PowerShellFileRun {
  runId: string;
  fileName: string;
  scriptBody: string;
}

const tempByConn = new WeakMap<object, string>();

export function newPowerShellRunId(): string {
  return `DHD-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function powershellFileCommand(remotePath: string): string {
  const quoted = remotePath.includes(" ") ? `"${remotePath}"` : remotePath;
  return `${POWERSHELL_FILE_PREFIX}${quoted}`;
}

export function isPowerShellFileCommand(command: string): boolean {
  return /-File\s+"?[^"]*DHD-[A-Za-z0-9-]+\.ps1"?/i.test(command);
}

export function runIdFromFileCommand(command: string): string | undefined {
  const match = command.match(/DHD-[A-Za-z0-9-]+/);
  return match?.[0];
}

export function remoteScriptPath(tempDir: string, fileName: string): string {
  const root = tempDir.replace(/[\\/]+$/, "");
  return `${root}\\${DHD_SCRIPT_DIR_NAME}\\${fileName}`;
}

export function cachedRemoteTemp(conn: object): string | undefined {
  return tempByConn.get(conn);
}

export function rememberRemoteTemp(conn: object, tempDir: string): void {
  tempByConn.set(conn, tempDir);
}

export function sftpWriteUtf8(sftp: SFTPWrapper, remotePath: string, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const stream = sftp.createWriteStream(remotePath);
    stream.on("error", (err: Error) => reject(err));
    stream.on("close", () => resolve());
    stream.end(Buffer.from(text, "utf8"));
  });
}

export function sftpMkdirIgnoreExists(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve) => {
    sftp.mkdir(remotePath, () => resolve());
  });
}

export function sftpUnlinkIgnore(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve) => {
    sftp.unlink(remotePath, () => resolve());
  });
}

export function openSftpRaw(conn: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    conn.sftp((err, wrapper) => {
      if (err) {
        reject(err);
        return;
      }
      wrapper.on("error", () => undefined);
      resolve(wrapper);
    });
  });
}
