export class RemotePathError extends Error {
  status = 400;
  constructor(message = "Invalid remote Windows path") {
    super(message);
    this.name = "RemotePathError";
  }
}

const INVALID_NAME = /[<>:"|?*\u0000-\u001f]/;

export function normalizeRemotePath(input: string): string {
  if (typeof input !== "string" || input.trim().length === 0) {
    throw new RemotePathError("Missing remote path");
  }
  if (input.includes("\0")) {
    throw new RemotePathError("Invalid remote path");
  }
  let decoded = input.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    throw new RemotePathError("Invalid remote path encoding");
  }
  const unified = decoded.replace(/\//g, "\\");
  const match = unified.match(/^([A-Za-z]):\\?(.*)$/);
  if (!match) {
    throw new RemotePathError("Remote path must be an absolute Windows path such as C:\\");
  }
  const drive = match[1].toUpperCase();
  const rest = match[2] ?? "";
  const parts = rest.split("\\").filter((part) => part.length > 0 && part !== ".");
  if (parts.some((part) => part === ".." || INVALID_NAME.test(part))) {
    throw new RemotePathError("Remote path escapes the allowed Windows location");
  }
  return parts.length > 0 ? `${drive}:\\${parts.join("\\")}` : `${drive}:\\`;
}

export function parentRemotePath(input: string): string | null {
  const normalized = normalizeRemotePath(input);
  if (/^[A-Z]:\\$/.test(normalized)) return null;
  const idx = normalized.lastIndexOf("\\");
  return idx <= 2 ? `${normalized.slice(0, 2)}\\` : normalized.slice(0, idx);
}

export function joinRemotePath(base: string, name: string): string {
  if (!name || name === "." || name === ".." || name.includes("\\") || name.includes("/") || INVALID_NAME.test(name)) {
    throw new RemotePathError("Invalid remote file name");
  }
  const root = normalizeRemotePath(base);
  return root.endsWith("\\") ? `${root}${name}` : `${root}\\${name}`;
}

export function remoteBaseName(input: string): string {
  const normalized = normalizeRemotePath(input);
  if (/^[A-Z]:\\$/.test(normalized)) return normalized;
  return normalized.slice(normalized.lastIndexOf("\\") + 1);
}
