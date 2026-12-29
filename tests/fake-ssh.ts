import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import type { Client } from "ssh2";
import { decodeRemotePowerShell } from "../server/src/ssh/client.js";

export type FakeResult = { stdout?: string; stderr?: string; code?: number } | Error | "hang";

export interface FakeConn extends EventEmitter {
  scripts: string[];
  /** Raw `exec` command lines, as sshd would hand them to `cmd.exe /c`. */
  commands: string[];
  files: Map<string, string>;
  ended: boolean;
  exec: (command: string, cb: (err: Error | undefined, stream?: unknown) => void) => void;
  sftp: (cb: (err: Error | undefined, sftp?: unknown) => void) => void;
  forwardOut: () => void;
  end: () => void;
}

export function decodeScript(command: string, stdin = ""): string {
  return decodeRemotePowerShell(command, stdin);
}

function fileFromCommand(command: string): string | undefined {
  const match = command.match(/-File\s+"?([^"]+\.ps1)"?/i);
  return match?.[1];
}

/** Minimal ssh2 Client double: records decoded PowerShell and answers via `handler`. */
export function createFakeConn(handler: (script: string) => FakeResult = () => ({ stdout: "" })): FakeConn & Client {
  const conn = new EventEmitter() as FakeConn;
  conn.scripts = [];
  conn.commands = [];
  conn.files = new Map();
  conn.ended = false;
  const open = new Set<EventEmitter>();
  conn.exec = (command, cb) => {
    if (conn.ended) throw new Error("Not connected");
    conn.commands.push(command);
    let stdin = "";
    let eof = false;
    const stream = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(),
      writable: true,
      write: (chunk: string | Buffer) => {
        stdin += chunk.toString();
        return true;
      },
      end: (chunk?: string | Buffer) => {
        if (eof) return;
        eof = true;
        stream.writable = false;
        if (chunk !== undefined) stdin += chunk.toString();
        setImmediate(() => run());
      },
      close: () => {
        if (!open.has(stream)) return;
        open.delete(stream);
        stream.emit("close", null);
      },
    });
    const run = () => {
      if (!open.has(stream)) return;
      const filePath = fileFromCommand(command);
      const uploaded = filePath ? [...conn.files.entries()].find(([key]) => filePath.endsWith(key) || key.endsWith(filePath) || key === filePath)?.[1] : undefined;
      const script = uploaded ?? decodeScript(command, stdin);
      conn.scripts.push(script);
      let result = handler(script);
      if (result !== "hang" && !(result instanceof Error) && /Write-Output \$env:TEMP/.test(script)) {
        const stdout = result.stdout ?? "";
        if (!/^[A-Za-z]:\\/.test(stdout.trim())) {
          result = { ...result, stdout: "C:\\Users\\alex\\AppData\\Local\\Temp\r\n" };
        }
      }
      if (result === "hang") return;
      if (result instanceof Error) {
        open.delete(stream);
        stream.emit("error", result);
        stream.emit("close", null);
        return;
      }
      setImmediate(() => {
        if (!open.has(stream)) return;
        open.delete(stream);
        if (result.stdout) stream.emit("data", Buffer.from(result.stdout));
        if (result.stderr) stream.stderr.emit("data", Buffer.from(result.stderr));
        stream.emit("close", result.code ?? 0);
      });
    };
    open.add(stream);
    setImmediate(() => cb(undefined, stream));
  };
  conn.sftp = (cb) => {
    if (conn.ended) {
      cb(new Error("Not connected"));
      return;
    }
    cb(undefined, {
      mkdir: (_path: string, done: (err?: Error | null) => void) => done(null),
      unlink: (remotePath: string, done: (err?: Error | null) => void) => {
        conn.files.delete(remotePath);
        done(null);
      },
      createWriteStream: (remotePath: string) => {
        const chunks: Buffer[] = [];
        return new Writable({
          write(chunk, _enc, done) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            done();
          },
          final(done) {
            conn.files.set(remotePath, Buffer.concat(chunks).toString("utf8"));
            done();
          },
        });
      },
      on: () => undefined,
      end: () => undefined,
    });
  };
  conn.forwardOut = () => undefined;
  conn.end = () => {
    if (conn.ended) return;
    conn.ended = true;
    for (const stream of [...open]) stream.close();
    conn.emit("close");
  };
  return conn as FakeConn & Client;
}
