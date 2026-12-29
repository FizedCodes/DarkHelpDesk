import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import {
  markSshClosingIntentionally,
  registerSshConnLog,
  sshSessionErrorLogLevel,
} from "../server/src/ssh/client.js";

describe("SSH idle pool close logging", () => {
  it("treats ECONNRESET during intentional idle cleanup as debug", () => {
    const conn = new EventEmitter() as never;
    registerSshConnLog(conn, "conn-test-1");
    expect(sshSessionErrorLogLevel(conn, new Error("read ECONNRESET"))).toBe("warn");
    markSshClosingIntentionally(conn);
    expect(sshSessionErrorLogLevel(conn, new Error("read ECONNRESET"))).toBe("debug");
    expect(sshSessionErrorLogLevel(conn, new Error("keepalive timeout"))).toBe("warn");
  });
});
