import fs from "node:fs/promises";
import path from "node:path";
import { parseCaptureMetadata, type CaptureMetadata } from "./layout.js";

export interface CachedCapture {
  capturedAt: string;
  files: string[];
  metadata: CaptureMetadata | null;
}

export interface HostScreenshotCache {
  hostId: string;
  latest: CachedCapture | null;
  previous: CachedCapture | null;
}

export class ScreenshotCache {
  constructor(private readonly root: string) {}

  hostDir(hostId: string): string {
    return path.join(this.root, hostId);
  }

  async ensure(): Promise<void> {
    await fs.mkdir(this.root, { recursive: true });
  }

  async read(hostId: string): Promise<HostScreenshotCache> {
    return {
      hostId,
      latest: await this.readSlot(hostId, "latest"),
      previous: await this.readSlot(hostId, "previous"),
    };
  }

  async store(hostId: string, sessionAbs: string, files: string[], metadata: CaptureMetadata | null): Promise<HostScreenshotCache> {
    await this.ensure();
    const hostDir = this.hostDir(hostId);
    const latestDir = path.join(hostDir, "latest");
    const previousDir = path.join(hostDir, "previous");
    const hadLatest = await exists(latestDir);
    if (hadLatest) {
      await fs.rm(previousDir, { recursive: true, force: true });
      await fs.rename(latestDir, previousDir);
    }
    await fs.mkdir(latestDir, { recursive: true });
    const saved: string[] = [];
    for (const file of files) {
      const name = path.basename(file);
      await fs.copyFile(path.join(sessionAbs, name), path.join(latestDir, name));
      saved.push(name);
    }
    if (metadata) {
      await fs.writeFile(path.join(latestDir, "monitors.json"), `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
    }
    await fs.writeFile(
      path.join(latestDir, "cache.json"),
      `${JSON.stringify({ capturedAt: metadata?.capturedAt ?? new Date().toISOString(), files: saved }, null, 2)}\n`,
      "utf8",
    );
    return this.read(hostId);
  }

  slotDir(hostId: string, slot: "latest" | "previous"): string {
    return path.join(this.hostDir(hostId), slot);
  }

  resolveFile(hostId: string, slot: "latest" | "previous", filename: string): string {
    if (!/^mon-\d+\.(png|jpg|jpeg)$/i.test(filename) || filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
      throw Object.assign(new Error("Invalid cache filename"), { status: 400 });
    }
    return path.join(this.slotDir(hostId, slot), filename);
  }

  private async readSlot(hostId: string, slot: "latest" | "previous"): Promise<CachedCapture | null> {
    const dir = path.join(this.hostDir(hostId), slot);
    try {
      const names = await fs.readdir(dir);
      const files = names.filter((name) => /^mon-\d+\.(png|jpg|jpeg)$/i.test(name));
      let metadata: CaptureMetadata | null = null;
      if (names.includes("monitors.json")) {
        metadata = parseCaptureMetadata(await fs.readFile(path.join(dir, "monitors.json"), "utf8"));
      }
      let capturedAt = metadata?.capturedAt ?? "";
      if (names.includes("cache.json")) {
        try {
          const cache = JSON.parse(await fs.readFile(path.join(dir, "cache.json"), "utf8")) as { capturedAt?: string };
          if (cache.capturedAt) capturedAt = cache.capturedAt;
        } catch {
          // Keep metadata timestamp.
        }
      }
      if (files.length === 0) return null;
      const ordered = metadata
        ? metadata.monitors.map((monitor) => monitor.file).filter((file) => files.includes(file))
        : files.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      if (!capturedAt) {
        let newest = 0;
        for (const file of files) {
          try {
            const stat = await fs.stat(path.join(dir, file));
            if (stat.mtimeMs > newest) newest = stat.mtimeMs;
          } catch {
            // Skip unreadable cache files.
          }
        }
        capturedAt = newest > 0 ? new Date(newest).toISOString() : new Date().toISOString();
      }
      return { capturedAt, files: ordered, metadata };
    } catch {
      return null;
    }
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}
