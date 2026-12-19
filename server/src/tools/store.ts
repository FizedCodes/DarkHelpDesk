import fs from "node:fs/promises";
import path from "node:path";
import type { CoopSession, PortForwardRule, ServerToolsState } from "./schema.js";

const EMPTY: ServerToolsState = { forwards: [], coop: [] };

export class ServerToolsStore {
  private state: ServerToolsState = { ...EMPTY, forwards: [], coop: [] };
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async load(): Promise<ServerToolsState> {
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<ServerToolsState>;
      this.state = {
        forwards: Array.isArray(parsed.forwards) ? parsed.forwards : [],
        coop: Array.isArray(parsed.coop) ? parsed.coop : [],
      };
    } catch {
      this.state = { forwards: [], coop: [] };
      await this.save();
    }
    return this.get();
  }

  get(): ServerToolsState {
    return {
      forwards: this.state.forwards.map((item) => ({ ...item })),
      coop: this.state.coop.map((item) => ({ ...item })),
    };
  }

  async setForwards(forwards: PortForwardRule[]): Promise<ServerToolsState> {
    const previous = this.get();
    this.state = { ...this.state, forwards };
    try {
      await this.save();
    } catch (err) {
      this.state = previous;
      throw err;
    }
    return this.get();
  }

  async setCoop(coop: CoopSession[]): Promise<ServerToolsState> {
    const previous = this.get();
    this.state = { ...this.state, coop };
    try {
      await this.save();
    } catch (err) {
      this.state = previous;
      throw err;
    }
    return this.get();
  }

  async replace(next: ServerToolsState): Promise<ServerToolsState> {
    const previous = this.get();
    this.state = {
      forwards: next.forwards.map((item) => ({ ...item })),
      coop: next.coop.map((item) => ({ ...item })),
    };
    try {
      await this.save();
    } catch (err) {
      this.state = previous;
      throw err;
    }
    return this.get();
  }

  private async save(): Promise<void> {
    this.writeChain = this.writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
      await fs.rename(tmp, this.filePath);
    });
    await this.writeChain;
  }
}
