import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import type { Client } from "ssh2";

export type FakeResult = { stdout?: string; stderr?: string; code?: number } | Error | "hang";

export interface FakeConn extends EventEmitter {
  scripts: string[];
  ended: boolean;
  exec: (command: string, cb: (err: Error | undefined, stream?: unknown) => void) => void;
  sftp: (cb: (err: Error | undefined, sftp?: unknown) => void) => void;
  forwardOut: () => void;
  end: () => void;
}

export function decodeScript(command: string): string {
  const match = command.match(/-EncodedCommand (\S+)/);
  return match ? Buffer.from(match[1], "base64").toString("utf16le") : command;
}

/** Minimal ssh2 Client double: records decoded PowerShell and answers via `handler`. */
export function createFakeConn(handler: (script: string) => FakeResult = () => ({ stdout: "" })): FakeConn & Client {
  const conn = new EventEmitter() as FakeConn;
  conn.scripts = [];
  conn.ended = false;
  const open = new Set<EventEmitter>();
  conn.exec = (command, cb) => {
    if (conn.ended) throw new Error("Not connected");
    const script = decodeScript(command);
    conn.scripts.push(script);
    const result = handler(script);
    const stream = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(),
      close: () => {
        open.delete(stream);
        stream.emit("close", null);
      },
    });
    open.add(stream);
    setImmediate(() => {
      if (result instanceof Error) {
        open.delete(stream);
        cb(result);
        return;
      }
      cb(undefined, stream);
      if (result === "hang") return;
      setImmediate(() => {
        if (!open.has(stream)) return;
        open.delete(stream);
        if (result.stdout) stream.emit("data", Buffer.from(result.stdout));
        if (result.stderr) stream.stderr.emit("data", Buffer.from(result.stderr));
        stream.emit("close", result.code ?? 0);
      });
    });
  };
  conn.sftp = (cb) => {
    if (conn.ended) {
      cb(new Error("Not connected"));
      return;
    }
    cb(undefined, {
      createWriteStream: () =>
        new Writable({
          write(_chunk, _enc, done) {
            done();
          },
        }),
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
