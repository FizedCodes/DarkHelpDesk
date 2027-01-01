import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export const DEFAULT_DESKTOP_VOLUME = 60;

const sessionPrefSchema = z.object({
  volume: z.coerce.number().int().min(0).max(100).default(100),
  muted: z.boolean().default(false),
});

export const mixerPrefsSchema = z.object({
  master: z.coerce.number().int().min(0).max(100).default(DEFAULT_DESKTOP_VOLUME),
  muted: z.boolean().default(false),
  captureMic: z.boolean().default(true),
  micVolume: z.coerce.number().int().min(0).max(300).default(80),
  micBoost: z.boolean().default(false),
  micAgc: z.boolean().default(true),
  autoDuck: z.boolean().default(true),
  voiceIsolation: z.boolean().default(true),
  voiceIsolationMode: z.enum(["light", "standard", "strong"]).default("light"),
  roomBoost: z.boolean().default(false),
  listenMode: z.enum(["voice", "room"]).default("voice"),
  micDevice: z.string().trim().min(1).max(240).default("auto"),
  outputDevice: z.string().trim().min(1).max(240).default("auto"),
  sessions: z.record(z.string(), sessionPrefSchema).default({}),
});

export const hostViewerPrefsSchema = z.object({
  mixer: mixerPrefsSchema.optional(),
  splitRatio: z.coerce.number().min(0.2).max(0.8).optional(),
  fitMode: z.enum(["window", "width"]).optional(),
  bottomMargin: z.coerce.number().int().min(0).max(300).optional(),
  theaterPlayer: z.boolean().optional(),
  playerWidth: z.coerce.number().int().min(0).max(8000).optional(),
  dualWidth: z.coerce.number().int().min(0).max(8000).optional(),
  desktopAudio: z.boolean().optional(),
});

export const viewerPrefsFileSchema = z.object({
  hosts: z.record(z.string(), hostViewerPrefsSchema).default({}),
});

export type MixerPrefs = z.infer<typeof mixerPrefsSchema>;
export type HostViewerPrefs = z.infer<typeof hostViewerPrefsSchema>;
export type ViewerPrefsFile = z.infer<typeof viewerPrefsFileSchema>;

export const DEFAULT_MIXER_PREFS: MixerPrefs = mixerPrefsSchema.parse({});

export function viewerPrefsPathFromDashboard(dashboardPath: string): string {
  return path.join(path.dirname(dashboardPath), "viewer-prefs.json");
}

export class ViewerPrefsStore {
  private data: ViewerPrefsFile = { hosts: {} };
  private writeChain: Promise<void> = Promise.resolve();
  private loaded = false;

  constructor(private readonly filePath: string) {}

  path(): string {
    return this.filePath;
  }

  async load(): Promise<ViewerPrefsFile> {
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as { hosts?: Record<string, unknown> };
      const hosts: Record<string, HostViewerPrefs> = {};
      for (const [hostId, value] of Object.entries(parsed.hosts ?? {})) {
        const one = hostViewerPrefsSchema.safeParse(value);
        if (one.success) hosts[hostId] = one.data;
      }
      this.data = { hosts };
    } catch {
      this.data = { hosts: {} };
    }
    this.loaded = true;
    return this.data;
  }

  async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.load();
  }

  async getHost(hostId: string): Promise<HostViewerPrefs> {
    await this.ensureLoaded();
    return this.data.hosts[hostId] ?? {};
  }

  async setHost(hostId: string, patch: HostViewerPrefs): Promise<HostViewerPrefs> {
    await this.ensureLoaded();
    const current = this.data.hosts[hostId] ?? {};
    const next: HostViewerPrefs = {
      ...current,
      ...patch,
      mixer: patch.mixer ? mixerPrefsSchema.parse({ ...(current.mixer ?? {}), ...patch.mixer }) : current.mixer,
    };
    this.data = { hosts: { ...this.data.hosts, [hostId]: next } };
    await this.save();
    return next;
  }

  private async save(): Promise<void> {
    const payload = `${JSON.stringify(this.data, null, 2)}\n`;
    this.writeChain = this.writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.writeFile(this.filePath, payload, "utf8");
    });
    await this.writeChain;
  }
}
