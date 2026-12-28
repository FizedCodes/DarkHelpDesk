import path from "node:path";
import { describe, expect, it } from "vitest";
import { PathTraversalError, resolveSafePath } from "../server/src/paths.js";

describe("archive path traversal protection", () => {
  const root = path.resolve("/tmp/dhd-logs");

  it("resolves a normal session file inside the log root", () => {
    const resolved = resolveSafePath(root, "Alex (ALEX-PC)/2026-12-19_15-04-05/verbose-scan.log");
    expect(resolved).toBe(path.join(root, "Alex (ALEX-PC)", "2026-12-19_15-04-05", "verbose-scan.log"));
  });

  it("rejects parent-directory traversal", () => {
    expect(() => resolveSafePath(root, "../etc/passwd")).toThrow(PathTraversalError);
    expect(() => resolveSafePath(root, "Alex (ALEX-PC)/../../secret.txt")).toThrow(PathTraversalError);
  });

  it("rejects encoded traversal, absolute paths, and null bytes", () => {
    expect(() => resolveSafePath(root, "%2e%2e/%2e%2e/etc/passwd")).toThrow(PathTraversalError);
    expect(() => resolveSafePath(root, "/etc/passwd")).toThrow(PathTraversalError);
    expect(() => resolveSafePath(root, "C:/Windows/notepad.exe")).toThrow(PathTraversalError);
    expect(() => resolveSafePath(root, "Alex/\0/scan.log")).toThrow(PathTraversalError);
  });
});
