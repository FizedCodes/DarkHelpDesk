import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const dir = path.join(process.cwd(), "agent/windows");
const read = (name: string) => fs.readFileSync(path.join(dir, name), "utf8");

describe("Periodic Snapshot Capture Windows 10/11 compatibility", () => {
  it("registers a real service host, not powershell.exe (SCM error 1053)", () => {
    const installer = read("Install-SnapshotAgent.ps1");
    const host = read("SnapshotServiceHost.cs");
    expect(host).toContain("ServiceBase");
    expect(host).toContain("protected override void OnStart");
    expect(host).toContain("protected override void OnStop");
    expect(installer).toContain("SnapshotServiceHost.cs");
    expect(installer).toContain("csc.exe");
    expect(installer).toContain("DarkHelpDeskSnapshotService.exe");
    expect(installer).not.toMatch(/BinaryPathName.*powershell/i);
    // Windows 10 may be 32-bit; both compiler locations are probed.
    expect(installer).toContain("Framework64\\v4.0.30319\\csc.exe");
    expect(installer).toContain("Framework\\v4.0.30319\\csc.exe");
  });

  it("pins TLS 1.2 so Windows 10 PS 5.1 uploads match Windows 11", () => {
    expect(read("DarkHelpDesk.SnapshotHelper.ps1")).toContain("SecurityProtocolType]::Tls12");
    expect(read("DarkHelpDesk.SnapshotService.ps1")).toContain("SecurityProtocolType]::Tls12");
  });

  it("sets DPI awareness before capturing scaled displays", () => {
    const helper = read("DarkHelpDesk.SnapshotHelper.ps1");
    expect(helper).toContain("SetProcessDpiAwarenessContext");
    expect(helper.indexOf("SetProcessDpiAwarenessContext")).toBeLessThan(helper.indexOf("Get-DesktopJpeg"));
  });

  it("uses only PowerShell 5.1 / .NET Framework APIs and ASCII script files", () => {
    for (const name of fs.readdirSync(dir)) {
      const bytes = fs.readFileSync(path.join(dir, name));
      expect([...bytes].every((b) => b < 128), `${name} must be ASCII (PS 5.1 reads BOM-less files as ANSI)`).toBe(true);
      const text = bytes.toString("utf8");
      expect(text, name).not.toContain("HashData(");
      expect(text, name).not.toContain("ToHexString");
      expect(text, name).not.toMatch(/\?\?|\?[^:]*:/); // no PS7-only ?? / ternary operators
    }
  });

  it("keeps the helper supervised and unbounded, and restarts a failed service", () => {
    const installer = read("Install-SnapshotAgent.ps1");
    const service = read("DarkHelpDesk.SnapshotService.ps1");
    expect(installer).toContain("ExecutionTimeLimit ([TimeSpan]::Zero)");
    expect(installer).toMatch(/sc\.exe failure .* restart/);
    expect(service).toContain("Start-ScheduledTask");
    expect(read("DarkHelpDesk.SnapshotStatus.ps1")).toContain("does not stop");
  });
});
