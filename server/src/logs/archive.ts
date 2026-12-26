import fs from "node:fs/promises";
import path from "node:path";
import { friendFolderName, resolveSafePath, sessionStamp, toPosixRelative } from "../paths.js";
import type { ArchiveFriend, ArchiveSession, FriendHost } from "../types.js";

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const TEXT_EXT = new Set([".log", ".md", ".txt", ".json"]);
const SESSION_STAMP = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/;
const RESERVED_ROOT_NAMES = new Set(["live-session.log", "live-session.log.1", ".cache"]);

export interface ArchiveListResult {
  friends: ArchiveFriend[];
  usedBytes: number;
}

export interface ArchiveDeleteResult {
  deleted: string[];
  reclaimedBytes: number;
  usedBytes: number;
}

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
    return (await this.listWithUsage()).friends;
  }

  async listWithUsage(): Promise<ArchiveListResult> {
    await this.ensureRoot();
    const entries = await fs.readdir(this.logRoot, { withFileTypes: true });
    const friends: ArchiveFriend[] = [];
    let usedBytes = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const friendPath = path.join(this.logRoot, entry.name);
      const sessions = await fs.readdir(friendPath, { withFileTypes: true });
      const sessionList: ArchiveSession[] = [];
      let folderBytes = 0;
      for (const session of sessions) {
        if (!session.isDirectory()) continue;
        const sessionPath = path.join(friendPath, session.name);
        const files = (await fs.readdir(sessionPath, { withFileTypes: true }))
          .filter((file) => file.isFile())
          .map((file) => file.name)
          .sort();
        const screenshots = files.filter((name) => /^mon-\d+\.(png|jpg|jpeg)$/i.test(name));
        const sizeBytes = await directorySize(sessionPath);
        folderBytes += sizeBytes;
        sessionList.push({
          id: session.name,
          files,
          empty: files.length === 0,
          failed: files.length === 0 || (screenshots.length === 0 && files.every((name) => name === "monitors.json")),
          screenshots,
          sizeBytes,
          date: sessionDate(session.name),
        });
      }
      sessionList.sort((a, b) => b.id.localeCompare(a.id));
      usedBytes += folderBytes;
      friends.push({ folder: entry.name, sessions: sessionList, sizeBytes: folderBytes });
    }
    friends.sort((a, b) => a.folder.localeCompare(b.folder));
    return { friends, usedBytes };
  }

  async usedBytes(): Promise<number> {
    return (await this.listWithUsage()).usedBytes;
  }

  async deletePaths(relativePaths: string[]): Promise<ArchiveDeleteResult> {
    if (!Array.isArray(relativePaths) || relativePaths.length === 0) {
      throw Object.assign(new Error("Select at least one archive path"), { status: 400 });
    }
    const deleted: string[] = [];
    let reclaimedBytes = 0;
    for (const rel of relativePaths) {
      const result = await this.deleteRelative(rel);
      deleted.push(...result.deleted);
      reclaimedBytes += result.reclaimedBytes;
    }
    return { deleted, reclaimedBytes, usedBytes: await this.usedBytes() };
  }

  async deleteOld(options: { folder?: string; olderThanDays?: number; keepLatest?: number }): Promise<ArchiveDeleteResult> {
    const olderThanDays = options.olderThanDays;
    const keepLatest = options.keepLatest;
    if (olderThanDays == null && keepLatest == null) {
      throw Object.assign(new Error("Provide olderThanDays or keepLatest"), { status: 400 });
    }
    if (olderThanDays != null && (!Number.isFinite(olderThanDays) || olderThanDays < 1)) {
      throw Object.assign(new Error("olderThanDays must be at least 1"), { status: 400 });
    }
    if (keepLatest != null && (!Number.isInteger(keepLatest) || keepLatest < 0)) {
      throw Object.assign(new Error("keepLatest must be 0 or greater"), { status: 400 });
    }
    const listed = await this.listWithUsage();
    const folders = options.folder ? listed.friends.filter((item) => item.folder === options.folder) : listed.friends;
    if (options.folder && folders.length === 0) {
      this.assertArchiveFolder(options.folder);
    }
    const cutoff = olderThanDays != null ? Date.now() - olderThanDays * 24 * 60 * 60 * 1000 : null;
    const targets: string[] = [];
    for (const friend of folders) {
      const ranked = [...friend.sessions].sort((a, b) => b.id.localeCompare(a.id));
      ranked.forEach((session, index) => {
        const stamp = sessionStampMs(session.id);
        const tooOld = cutoff != null && stamp != null && stamp < cutoff;
        const extra = keepLatest != null && index >= keepLatest;
        if (tooOld || extra) targets.push(`${friend.folder}/${session.id}`);
      });
    }
    if (targets.length === 0) {
      return { deleted: [], reclaimedBytes: 0, usedBytes: listed.usedBytes };
    }
    return this.deletePaths(targets);
  }

  async deleteAll(folder?: string): Promise<ArchiveDeleteResult> {
    const listed = await this.listWithUsage();
    const folders = folder ? listed.friends.filter((item) => item.folder === folder) : listed.friends;
    if (folder && folders.length === 0) this.assertArchiveFolder(folder);
    const targets = folders.map((item) => item.folder);
    if (targets.length === 0) {
      return { deleted: [], reclaimedBytes: 0, usedBytes: listed.usedBytes };
    }
    return this.deletePaths(targets);
  }

  private async deleteRelative(relativePath: string): Promise<{ deleted: string[]; reclaimedBytes: number }> {
    const abs = this.resolve(relativePath);
    this.assertDeletable(relativePath, abs);
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch {
      throw Object.assign(new Error("Archive path not found"), { status: 404 });
    }
    const reclaimedBytes = stat.isDirectory() ? await directorySize(abs) : stat.size;
    await fs.rm(abs, { recursive: true, force: true });
    await this.removeEmptyParents(abs);
    return { deleted: [toPosixRelative(this.logRoot, abs)], reclaimedBytes };
  }

  private assertDeletable(relativePath: string, abs: string): void {
    const rel = toPosixRelative(this.logRoot, abs);
    if (!rel || rel === ".") {
      throw Object.assign(new Error("Refusing to delete the archive root"), { status: 400 });
    }
    const top = rel.split("/")[0] ?? "";
    if (RESERVED_ROOT_NAMES.has(top) || top.startsWith(".")) {
      throw Object.assign(new Error("That archive path cannot be deleted"), { status: 400 });
    }
    if (relativePath.replace(/\\/g, "/").split("/").some((part) => part === ".." || part === "")) {
      // resolve() already rejects traversal; keep a second guard for empty segments after decode.
    }
  }

  private assertArchiveFolder(folder: string): void {
    this.resolve(folder);
    if (folder.includes("/") || folder.includes("\\") || folder.includes("..")) {
      throw Object.assign(new Error("Invalid archive folder"), { status: 400 });
    }
  }

  private async removeEmptyParents(abs: string): Promise<void> {
    let current = path.dirname(abs);
    const root = path.resolve(this.logRoot);
    while (current.startsWith(root) && current !== root) {
      try {
        const entries = await fs.readdir(current);
        if (entries.length > 0) return;
        await fs.rmdir(current);
      } catch {
        return;
      }
      current = path.dirname(current);
    }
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

async function directorySize(dir: string): Promise<number> {
  let total = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await directorySize(abs);
    else if (entry.isFile()) total += (await fs.stat(abs)).size;
  }
  return total;
}

export function sessionDate(sessionId: string): string {
  const match = sessionId.match(/^(\d{4}-\d{2}-\d{2})/);
  return match?.[1] ?? "Unknown date";
}

function sessionStampMs(sessionId: string): number | null {
  if (!SESSION_STAMP.test(sessionId)) return null;
  const iso = `${sessionId.slice(0, 10)}T${sessionId.slice(11).replace(/-/g, ":")}`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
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
