import fs from "node:fs/promises";
import path from "node:path";

export const LAB_AUTHORIZED_KEYS = "C:/ProgramData/ssh/dhd-dc2_authorized_keys";

const KEY_TYPE_RE = /^(ssh-|ecdsa-|sk-ssh-|sk-ecdsa-)/;

/** Parse an authorized_keys line. Options may precede the key type. */
export function parseAuthorizedKeyLine(line: string): { type: string; blob: string } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const parts = trimmed.split(/\s+/);
  const typeIndex = parts.findIndex((part) => KEY_TYPE_RE.test(part));
  if (typeIndex < 0) return null;
  const type = parts[typeIndex] ?? "";
  const blob = parts[typeIndex + 1] ?? "";
  if (!type || !blob) return null;
  return { type, blob };
}

export function authorizedKeyBlob(line: string): string {
  return parseAuthorizedKeyLine(line)?.blob ?? "";
}

export async function appendAuthorizedKeyLine(
  filePath: string,
  line: string,
): Promise<"appended" | "exists" | "unavailable"> {
  const trimmed = line.trim();
  if (!trimmed) return "unavailable";
  try {
    await fs.access(path.dirname(filePath));
  } catch {
    return "unavailable";
  }
  let current = "";
  try {
    current = await fs.readFile(filePath, "utf8");
  } catch {
    current = "";
  }
  const blob = authorizedKeyBlob(trimmed);
  if (!blob) return "unavailable";
  const lines = current.split(/\r?\n/);
  const first = lines.findIndex((existing) => authorizedKeyBlob(existing) === blob);
  if (first >= 0) {
    const unique = lines.filter((existing, index) => index === first || authorizedKeyBlob(existing) !== blob);
    if (unique.length === lines.length && lines[first]?.trim() === trimmed) return "exists";
    unique[first] = trimmed;
    await fs.writeFile(filePath, unique.join("\n").trimEnd() + "\n", { encoding: "utf8", mode: 0o600 });
    return "appended";
  }
  const next = `${current.replace(/\s*$/, "")}${current.trim() ? "\n" : ""}${trimmed}\n`;
  await fs.writeFile(filePath, next, { encoding: "utf8", mode: 0o600 });
  return "appended";
}

/** Remove only the line whose base64 key blob matches. Other hosts stay. */
export async function removeAuthorizedKeyLine(
  filePath: string,
  lineOrKey: string,
): Promise<"removed" | "missing" | "unavailable"> {
  const blob = authorizedKeyBlob(lineOrKey);
  if (!blob) return "unavailable";
  try {
    await fs.access(path.dirname(filePath));
  } catch {
    return "unavailable";
  }
  let current = "";
  try {
    current = await fs.readFile(filePath, "utf8");
  } catch {
    return "missing";
  }
  const lines = current.split(/\r?\n/);
  const kept = lines.filter((line) => {
    if (!line.trim()) return false;
    return authorizedKeyBlob(line) !== blob;
  });
  if (kept.length === lines.filter((line) => line.trim()).length) return "missing";
  const next = kept.length ? `${kept.join("\n")}\n` : "";
  await fs.writeFile(filePath, next, { encoding: "utf8", mode: 0o600 });
  return "removed";
}
