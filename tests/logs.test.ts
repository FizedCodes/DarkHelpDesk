import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ArchiveStore, buildDiagnosis } from "../server/src/logs/archive.js";
import { formatBanner, formatLiveLine } from "../server/src/logs/format.js";
import { LiveLog } from "../server/src/logs/live.js";
import { friendFolderName, sessionStamp } from "../server/src/paths.js";
import { makeTempEnv, sampleHost } from "./helpers.js";

describe("live log formatting and archiving", () => {
  const host = { name: "Alex", hostname: "ALEX-PC" };

  it("formats labeled live lines and start/end banners", () => {
    const date = new Date("2026-12-19T15:04:05");
    expect(formatLiveLine(host, "CPU load 12%", date)).toBe("[Alex | ALEX-PC | 15:04:05] CPU load 12%");
    expect(formatBanner("START", "SCAN", host, date)).toContain("SCAN START | Alex | ALEX-PC | 2026-12-19 15:04:05");
    expect(formatBanner("END", "SCAN", host, date)).toContain("SCAN END | Alex | ALEX-PC");
  });

  it("appends live lines and writes a timestamped session archive", async () => {
    const { env } = await makeTempEnv();
    const live = new LiveLog(env.logRoot);
    const archives = new ArchiveStore(env.logRoot);
    await live.append(formatBanner("START", "SCAN", host));
    await live.append(formatLiveLine(host, "Silent diagnostic suite completed"));
    const tail = await live.readTail();
    expect(tail).toContain("[Alex | ALEX-PC |");
    expect(tail).toContain("SCAN START");

    const stamp = sessionStamp(new Date("2026-12-19T15:04:05"));
    const session = await archives.createSession(
      { id: "1", ...sampleHost },
      stamp,
    );
    await archives.writeSessionFile(session.abs, "verbose-scan.log", "scan body\n");
    await archives.writeSessionFile(session.abs, "diagnosis.md", buildDiagnosis({ id: "1", ...sampleHost }, "Disk C: free space 12 GB", new Date()));

    const listed = await archives.list();
    expect(listed[0]?.folder).toBe(friendFolderName("Alex", "ALEX-PC"));
    expect(listed[0]?.sessions[0]?.files).toEqual(["diagnosis.md", "verbose-scan.log"]);
    const scan = await fs.readFile(path.join(session.abs, "verbose-scan.log"), "utf8");
    expect(scan).toContain("scan body");
  });
});
