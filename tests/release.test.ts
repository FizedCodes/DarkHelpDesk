import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classifyChassis, parseDeviceOutput, DEVICE_JSON_MARKER } from "../server/src/hosts/device.js";
import { parseLogLine } from "../server/src/logs/colorize.js";
import { parseMonitorBounds } from "../server/src/remote/monitors.js";
import { parseZeroTierPath } from "../server/src/remote/network.js";
import { parsePlacesOutput } from "../server/src/remote/places.js";
import { decorateMonitorLayouts, physicalPositionTag, sortMonitorsByPhysical } from "../server/src/screenshots/layout.js";
import { BLOCKED_KEX_ALGORITHM, sshKexAlgorithms } from "../server/src/ssh/kex.js";
import { handoffSocksSocket, socks5Connect } from "../server/src/ssh/socks.js";
describe("physical monitor sorting and layout tags", () => {
  it("sorts by x then y instead of DISPLAY enumeration order", () => {
    const monitors = parseMonitorBounds(`
\\\\.\\DISPLAY2|1920|0|1280|1024|0
\\\\.\\DISPLAY1|0|0|1920|1080|1
\\\\.\\DISPLAY3|0|-1080|1920|1080|0
`);
    expect(monitors.map((item) => item.name)).toEqual(["\\\\.\\DISPLAY3", "\\\\.\\DISPLAY1", "\\\\.\\DISPLAY2"]);
    expect(sortMonitorsByPhysical([
      { x: 1920, y: 0 },
      { x: 0, y: 40 },
      { x: 0, y: 0 },
    ])).toEqual([
      { x: 0, y: 0 },
      { x: 0, y: 40 },
      { x: 1920, y: 0 },
    ]);
  });

  it("tags Left/Center/Right and keeps Primary, resolution, and DISPLAY id", () => {
    const decorated = decorateMonitorLayouts([
      { name: "\\\\.\\DISPLAY2", file: "mon-2.png", x: 1920, y: 0, width: 1920, height: 1080, primary: false },
      { name: "\\\\.\\DISPLAY1", file: "mon-1.png", x: 0, y: 0, width: 1920, height: 1080, primary: true },
    ]);
    expect(decorated.map((item) => item.position)).toEqual(["Left", "Right"]);
    expect(decorated[0]).toMatchObject({ name: "DISPLAY1", primary: true, width: 1920, height: 1080 });
    expect(physicalPositionTag({ x: 0, y: 0 }, [{ x: 0, y: 0 }])).toBe("Center");
  });
});

describe("log colorizer parsing", () => {
  it("splits host tags, timestamps, commands, success, warnings, and errors", () => {
    const live = parseLogLine("[Alex | ALEX-PC | 15:04:05] Screenshot failed: timed out");
    expect(live.spans.map((span) => span.tone)).toContain("host");
    expect(live.spans.map((span) => span.tone)).toContain("timestamp");
    expect(live.tone).toBe("error");
    expect(parseLogLine("========== SCAN START | Alex | ALEX-PC | 2026-12-19 15:04:05 ==========").tone).toBe("banner");
    expect(parseLogLine("[Alex | ALEX-PC | 15:04:05] Captured 2 monitor image(s)").tone).toBe("success");
    expect(parseLogLine("[Alex | ALEX-PC | 15:04:05] warning: weak Wi-Fi").tone).toBe("warn");
    expect(parseLogLine("Get-NetAdapter").tone).toBe("command");
    expect(parseLogLine("[Alex | ALEX-PC | 15:04:05] hello").spans[1]?.text).toBe("Alex");
  });
});

describe("SSH KEX exclusion and SOCKS5 handoff", () => {
  it("excludes mlkem768x25519-sha256 from the connectSsh KEX list", () => {
    const kex = sshKexAlgorithms();
    expect(kex).not.toContain(BLOCKED_KEX_ALGORITHM);
    expect(kex[0]).toBe("curve25519-sha256");
  });

  it("resets readableFlowing to null and still delivers leftover bytes after SOCKS5", async () => {
    const target = net.createServer((socket) => {
      socket.write("SSH-2.0-test\r\n");
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", () => resolve()));
    const targetPort = (target.address() as net.AddressInfo).port;
    const socks = net.createServer((socket) => {
      let stage: "greeting" | "connect" = "greeting";
      socket.on("data", (chunk) => {
        if (stage === "greeting") {
          socket.write(Buffer.from([0x05, 0x00]));
          stage = "connect";
          return;
        }
        if (stage === "connect") {
          const dest = net.connect(targetPort, "127.0.0.1", () => {
            socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            dest.pipe(socket);
            socket.pipe(dest);
          });
          dest.on("error", () => socket.destroy());
        }
      });
    });
    const socksPort = await new Promise<number>((resolve) => {
      socks.listen(0, "127.0.0.1", () => resolve((socks.address() as net.AddressInfo).port));
    });
    const client = await socks5Connect({ host: "127.0.0.1", port: socksPort }, { host: "127.0.0.1", port: targetPort });
    const handed = handoffSocksSocket(client);
    expect((handed as net.Socket & { readableFlowing?: boolean | null }).readableFlowing ?? null).toBe(null);
    const banner = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("SSH banner timed out after SOCKS5 handoff")), 3000);
      client.once("data", (chunk) => {
        clearTimeout(timer);
        resolve(chunk.toString("utf8"));
      });
      client.once("error", reject);
    });
    expect(banner).toContain("SSH-2.0-test");
    client.destroy();
    await new Promise<void>((resolve) => socks.close(() => resolve()));
    await new Promise<void>((resolve) => target.close(() => resolve()));
  });

  it("delivers a coalesced SOCKS5 reply and SSH banner without re-entering the handshake listener", async () => {
    const socks = net.createServer((socket) => {
      let stage: "greeting" | "connect" = "greeting";
      socket.on("data", () => {
        if (stage === "greeting") {
          socket.write(Buffer.from([0x05, 0x00]));
          stage = "connect";
          return;
        }
        socket.write(
          Buffer.concat([
            Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]),
            Buffer.from("SSH-2.0-coalesced\r\n"),
          ]),
        );
      });
    });
    const socksPort = await new Promise<number>((resolve) => {
      socks.listen(0, "127.0.0.1", () => resolve((socks.address() as net.AddressInfo).port));
    });
    const client = await Promise.race([
      socks5Connect({ host: "127.0.0.1", port: socksPort }, { host: "127.0.0.1", port: 22 }),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("SOCKS5 connect looped or stalled on coalesced banner")), 2000);
      }),
    ]);
    const banner = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Coalesced SSH banner was not delivered")), 2000);
      const onData = (chunk: Buffer) => {
        clearTimeout(timer);
        client.off("data", onData);
        resolve(chunk.toString("utf8"));
      };
      client.on("data", onData);
      client.once("error", reject);
    });
    expect(banner).toContain("SSH-2.0-coalesced");
    client.destroy();
    await new Promise<void>((resolve) => socks.close(() => resolve()));
  });
});

describe("target PC ZeroTier firewall setup", () => {
  it("resets legacy peer blocks and scopes SSH to the ZeroTier subnet", async () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const script = await fs.readFile(path.join(root, "scripts", "Setup-Target-PC.ps1"), "utf8");
    expect(script).toContain("DarkTech-ZeroTier-Block-Peers");
    expect(script).toContain("Remove-NetFirewallRule");
    expect(script).toContain("10.241.0.0/16");
    expect(script).not.toMatch(/10\.241\.72\.\d+/);
    expect(script).toContain("PasswordAuthentication no");
  });
});

describe("device identity and network extras", () => {
  it("classifies laptops from chassis or battery and parses device JSON", () => {
    expect(classifyChassis([10], false)).toBe("Laptop");
    expect(classifyChassis([3], false)).toBe("Desktop");
    expect(classifyChassis([], true)).toBe("Laptop");
    const parsed = parseDeviceOutput(
      `${DEVICE_JSON_MARKER}${JSON.stringify({
        kind: "Laptop",
        chassisTypes: [10],
        battery: { present: true, percent: 81, charging: true, pluggedIn: true, status: "2" },
        sampledAt: "2026-12-19T00:00:00.000Z",
      })}`,
    );
    expect(parsed.kind).toBe("Laptop");
    expect(parsed.battery.percent).toBe(81);
  });

  it("parses This PC drives and ZeroTier direct vs relay peers", () => {
    const places = parsePlacesOutput("PIN=Desktop|C:\\Users\\Alex\\Desktop\nDRIVE=C:\\|100|200|Windows\nDRIVE=D:\\|50|80|Data");
    expect(places.pins[0]?.path).toContain("Desktop");
    expect(places.drives.map((drive) => drive.path)).toEqual(["C:\\", "D:\\"]);
    expect(parseZeroTierPath("abcdef1234 10.241.0.10 12 DIRECT 3").path).toBe("direct");
    expect(parseZeroTierPath("abcdef1234 10.241.0.10 40 RELAY").path).toBe("relay");
    expect(parseZeroTierPath("fcbaeb9b6c 1.14.2 LEAF 8 DIRECT 192.168.1.20/9993")).toMatchObject({
      path: "direct",
      latencyMs: 8,
      peer: "fcbaeb9b6c",
    });
  });
});
