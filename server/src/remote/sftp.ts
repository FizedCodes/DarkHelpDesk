import type { Client, SFTPWrapper } from "ssh2";
import { openSftp, SshError } from "../ssh/client.js";
import { joinRemotePath, normalizeRemotePath, parentRemotePath } from "./winpath.js";

export interface RemoteEntry {
  name: string;
  path: string;
  type: "dir" | "file" | "other";
  size: number;
  mtime: string | null;
}

export async function withSftp<T>(conn: Client, fn: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
  const sftp = await openSftp(conn);
  try {
    return await fn(sftp);
  } finally {
    sftp.end();
  }
}

export function sftpList(sftp: SFTPWrapper, remotePath: string): Promise<RemoteEntry[]> {
  const dir = normalizeRemotePath(remotePath);
  return new Promise((resolve, reject) => {
    sftp.readdir(dir, (err, list) => {
      if (err) {
        reject(new SshError(err.message));
        return;
      }
      const entries = list
        .filter((item) => item.filename !== "." && item.filename !== "..")
        .map((item) => {
          const isDir = Boolean(item.attrs.isDirectory?.() ?? ((item.attrs.mode ?? 0) & 0o40000));
          return {
            name: item.filename,
            path: joinRemotePath(dir, item.filename),
            type: isDir ? "dir" : "file",
            size: item.attrs.size ?? 0,
            mtime: item.attrs.mtime ? new Date(item.attrs.mtime * 1000).toISOString() : null,
          } satisfies RemoteEntry;
        })
        .sort((a, b) => {
          if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
          return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
        });
      resolve(entries);
    });
  });
}

export function sftpStat(sftp: SFTPWrapper, remotePath: string): Promise<{ size: number; isDirectory: boolean }> {
  const target = normalizeRemotePath(remotePath);
  return new Promise((resolve, reject) => {
    sftp.stat(target, (err, stats) => {
      if (err) {
        reject(new SshError(err.message));
        return;
      }
      resolve({
        size: stats.size ?? 0,
        isDirectory: Boolean(stats.isDirectory?.() ?? ((stats.mode ?? 0) & 0o40000)),
      });
    });
  });
}

export function sftpRename(sftp: SFTPWrapper, fromPath: string, toPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rename(normalizeRemotePath(fromPath), normalizeRemotePath(toPath), (err) => {
      if (err) reject(new SshError(err.message));
      else resolve();
    });
  });
}

export function sftpDelete(sftp: SFTPWrapper, remotePath: string, isDirectory: boolean): Promise<void> {
  const target = normalizeRemotePath(remotePath);
  return new Promise((resolve, reject) => {
    const done = (err: Error | null | undefined) => {
      if (err) reject(new SshError(err.message));
      else resolve();
    };
    if (isDirectory) sftp.rmdir(target, done);
    else sftp.unlink(target, done);
  });
}

export function sftpMkdir(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(normalizeRemotePath(remotePath), (err) => {
      if (err) reject(new SshError(err.message));
      else resolve();
    });
  });
}

export function sftpWriteFile(sftp: SFTPWrapper, remotePath: string, data: Buffer): Promise<void> {
  const target = remotePath.includes(":\\") || /^[A-Za-z]:/.test(remotePath) ? normalizeRemotePath(remotePath) : remotePath;
  return new Promise((resolve, reject) => {
    const stream = sftp.createWriteStream(target);
    stream.on("error", (err: Error) => reject(new SshError(err.message)));
    stream.on("close", () => resolve());
    stream.end(data);
  });
}

export function sftpReadFile(sftp: SFTPWrapper, remotePath: string): Promise<Buffer> {
  const target = normalizeRemotePath(remotePath);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const stream = sftp.createReadStream(target);
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("error", (err: Error) => reject(new SshError(err.message)));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

export function listingPayload(remotePath: string, entries: RemoteEntry[]) {
  const path = normalizeRemotePath(remotePath);
  return {
    path,
    parent: parentRemotePath(path),
    entries,
  };
}
