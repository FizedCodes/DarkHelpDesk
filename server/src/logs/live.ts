import fs from "node:fs/promises";
import path from "node:path";

export class LiveLog {
  private chain: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<(chunk: string) => void>();

  constructor(private readonly logRoot: string) {}

  filePath(): string {
    return path.join(this.logRoot, "live-session.log");
  }

  async ensure(): Promise<void> {
    await fs.mkdir(this.logRoot, { recursive: true });
    try {
      await fs.access(this.filePath());
    } catch {
      await fs.writeFile(this.filePath(), "", "utf8");
    }
  }

  subscribe(listener: (chunk: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async append(line: string): Promise<void> {
    const text = line.endsWith("\n") ? line : `${line}\n`;
    this.chain = this.chain.then(async () => {
      await this.ensure();
      await fs.appendFile(this.filePath(), text, "utf8");
      for (const listener of this.listeners) listener(text);
    });
    await this.chain;
  }

  async appendMany(lines: string[]): Promise<void> {
    for (const line of lines) {
      await this.append(line);
    }
  }

  async readTail(maxBytes = 200_000): Promise<string> {
    await this.ensure();
    const handle = await fs.open(this.filePath(), "r");
    try {
      const stat = await handle.stat();
      const start = Math.max(0, stat.size - maxBytes);
      const length = stat.size - start;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      return buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  }
}
