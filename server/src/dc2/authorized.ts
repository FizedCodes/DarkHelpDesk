import fs from "node:fs/promises";
import path from "node:path";

export const LAB_AUTHORIZED_KEYS = "C:/ProgramData/ssh/dhd-dc2_authorized_keys";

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
  const key = trimmed.split(/\s+/).find((part) => part.startsWith("ssh-") || part.startsWith("ecdsa-")) ?? trimmed;
  if (current.includes(key)) return "exists";
  const next = `${current.replace(/\s*$/, "")}${current.trim() ? "\n" : ""}${trimmed}\n`;
  await fs.writeFile(filePath, next, { encoding: "utf8", mode: 0o600 });
  return "appended";
}
