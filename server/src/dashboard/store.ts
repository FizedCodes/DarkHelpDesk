import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { DashboardPrefs, SshRouteMode } from "../types.js";

const prefsSchema = z.object({
  sshRoute: z.enum(["auto", "grokbot", "lab"]).default("auto"),
});

export class DashboardStore {
  private prefs: DashboardPrefs = { sshRoute: "auto" };
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly dashboardPath: string) {}

  async load(): Promise<DashboardPrefs> {
    try {
      const raw = await fs.readFile(this.dashboardPath, "utf8");
      this.prefs = prefsSchema.parse(JSON.parse(raw) as unknown);
    } catch {
      this.prefs = { sshRoute: "auto" };
      await this.save(this.prefs);
    }
    return this.prefs;
  }

  get(): DashboardPrefs {
    return this.prefs;
  }

  getRoute(): SshRouteMode {
    return this.prefs.sshRoute;
  }

  async setRoute(sshRoute: SshRouteMode): Promise<DashboardPrefs> {
    const next = prefsSchema.parse({ sshRoute });
    this.prefs = next;
    await this.save(next);
    return next;
  }

  private async save(prefs: DashboardPrefs): Promise<void> {
    this.writeChain = this.writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.dashboardPath), { recursive: true });
      const tmp = `${this.dashboardPath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, `${JSON.stringify(prefs, null, 2)}\n`, "utf8");
      await fs.rename(tmp, this.dashboardPath);
    });
    await this.writeChain;
  }
}
