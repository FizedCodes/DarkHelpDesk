import path from "node:path";

const WINDOWS_RESERVED = /[<>:"/\\|?*\u0000-\u001f]/g;

export class PathTraversalError extends Error {
  constructor(message = "Path escapes the allowed root") {
    super(message);
    this.name = "PathTraversalError";
  }
}

export function sanitizeFolderPart(value: string): string {
  const cleaned = value.replace(WINDOWS_RESERVED, "_").replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 80) : "unknown";
}

export function friendFolderName(name: string, hostname: string): string {
  return `${sanitizeFolderPart(name)} (${sanitizeFolderPart(hostname)})`;
}

export function sessionStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

export function decodeArchivePath(input: string): string {
  if (typeof input !== "string" || input.length === 0) {
    throw new PathTraversalError("Missing archive path");
  }
  if (input.includes("\0")) {
    throw new PathTraversalError("Invalid archive path");
  }
  let decoded = input;
  try {
    decoded = decodeURIComponent(input);
  } catch {
    throw new PathTraversalError("Invalid archive path encoding");
  }
  if (decoded.includes("\0")) {
    throw new PathTraversalError("Invalid archive path");
  }
  return decoded.replace(/\\/g, "/");
}

export function resolveSafePath(root: string, relativePath: string): string {
  const decoded = decodeArchivePath(relativePath);
  if (path.isAbsolute(decoded) || /^[a-zA-Z]:/.test(decoded) || decoded.startsWith("//")) {
    throw new PathTraversalError("Absolute archive paths are not allowed");
  }
  const segments = decoded.split("/").filter((part) => part.length > 0 && part !== ".");
  if (segments.some((part) => part === "..")) {
    throw new PathTraversalError();
  }
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, ...segments);
  const relative = path.relative(resolvedRoot, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new PathTraversalError();
  }
  return resolved;
}

export function toPosixRelative(root: string, absolutePath: string): string {
  return path.relative(path.resolve(root), absolutePath).split(path.sep).join("/");
}
