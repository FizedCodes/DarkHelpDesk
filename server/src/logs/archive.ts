import fs from "node:fs/promises";
import path from "node:path";
import { friendFolderName, resolveSafePath, sessionStamp, toPosixRelative } from "../paths.js";
import type { ArchiveFriend, FriendHost } from "../types.js";

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const TEXT_EXT = new Set([".log", ".md", ".txt", ".json"]);

export class ArchiveStore {
  constructor(private readonly logRoot: string) {}

  root(): string {
    return this.logRoot;
  }

  async ensureRoot(): Promise<void> {
    await fs.mkdir(this.logRoot, { recursive: true });
  }

  sessionDir(host: FriendHost, stamp = sessionStamp()): { abs: string; rel: string; stamp: string } {
    const folder = friendFolderName(host.name, host.hostname);
    const rel = `${folder}/${stamp}`;
    return {
      abs: path.join(this.logRoot, folder, stamp),
      rel,
      stamp,
    };
  }

  async createSession(host: FriendHost, stamp = sessionStamp()): Promise<{ abs: string; rel: string; stamp: string }> {
    const session = this.sessionDir(host, stamp);
    await fs.mkdir(session.abs, { recursive: true });
    return session;
  }

  async writeSessionFile(sessionAbs: string, filename: string, contents: string | Buffer): Promise<void> {
    if (filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
      throw new Error("Invalid session filename");
    }
    await fs.writeFile(path.join(sessionAbs, filename), contents);
  }

  async list(): Promise<ArchiveFriend[]> {
    await this.ensureRoot();
    const entries = await fs.readdir(this.logRoot, { withFileTypes: true });
    const friends: ArchiveFriend[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const friendPath = path.join(this.logRoot, entry.name);
      const sessions = await fs.readdir(friendPath, { withFileTypes: true });
      const sessionList = [];
      for (const session of sessions) {
        if (!session.isDirectory()) continue;
        const sessionPath = path.join(friendPath, session.name);
        const files = (await fs.readdir(sessionPath, { withFileTypes: true }))
          .filter((file) => file.isFile())
          .map((file) => file.name)
          .sort();
        const screenshots = files.filter((name) => /^mon-\d+\.(png|jpg|jpeg)$/i.test(name));
        sessionList.push({
          id: session.name,
          files,
          empty: files.length === 0,
          failed: files.length === 0 || (screenshots.length === 0 && files.every((name) => name === "monitors.json")),
          screenshots,
        });
      }
      sessionList.sort((a, b) => b.id.localeCompare(a.id));
      friends.push({ folder: entry.name, sessions: sessionList });
    }
    friends.sort((a, b) => a.folder.localeCompare(b.folder));
    return friends;
  }

  resolve(relativePath: string): string {
    return resolveSafePath(this.logRoot, relativePath);
  }

  async readText(relativePath: string): Promise<string> {
    const abs = this.resolve(relativePath);
    const ext = path.extname(abs).toLowerCase();
    if (!TEXT_EXT.has(ext)) {
      throw Object.assign(new Error("Not a readable text archive file"), { status: 400 });
    }
    return fs.readFile(abs, "utf8");
  }

  fileKind(relativePath: string): "text" | "image" | "other" {
    const ext = path.extname(relativePath).toLowerCase();
    if (TEXT_EXT.has(ext)) return "text";
    if (IMAGE_EXT.has(ext)) return "image";
    return "other";
  }

  relativeFromAbs(abs: string): string {
    return toPosixRelative(this.logRoot, abs);
  }
}

export function buildDiagnosis(host: FriendHost, scanText: string, startedAt: Date): string {
  const findings: string[] = [];
  const lower = scanText.toLowerCase();

  const diskMatches = [...scanText.matchAll(/([A-Z]:).*?free(?:\s+space)?[:\s]+([0-9.]+)\s*(GB|MB|%)/gi)];
  for (const match of diskMatches) {
    findings.push(`Disk ${match[1]} reported free space ${match[2]} ${match[3]}.`);
  }

  const errorCount = (scanText.match(/\b(Error|Critical)\b/g) ?? []).length;
  if (errorCount > 0) {
    findings.push(`Scan text contains ${errorCount} Error/Critical markers. Review the event log sections.`);
  }

  if (lower.includes("zerotier") && lower.includes("stopped")) {
    findings.push("A ZeroTier-related service appears stopped.");
  }

  if (lower.includes("audiosrv") && (lower.includes("stopped") || lower.includes("not running"))) {
    findings.push("Windows Audio service does not look healthy.");
  }

  if (findings.length === 0) {
    findings.push("No automatic warnings were extracted. Review verbose-scan.log for full detail.");
  }

  return [
    `# Diagnosis — ${host.name} (${host.hostname})`,
    "",
    `- ZeroTier IP: ${host.zerotierIp}`,
    `- Scan started: ${startedAt.toISOString()}`,
    `- SSH user: ${host.sshUsername}`,
    "",
    "## Automatic notes",
    "",
    ...findings.map((item) => `- ${item}`),
    "",
    "## Next steps",
    "",
    "- Open `verbose-scan.log` in this folder for the full silent diagnostic output.",
    "- If displays were captured, review `mon-*.png` in the same session folder.",
    "",
  ].join("\n");
}
