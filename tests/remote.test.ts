import { EventEmitter } from "node:events";
import net from "node:net";
import { describe, expect, it } from "vitest";
import { parseMonitorBounds } from "../server/src/remote/monitors.js";
import { parseScanLine, SizeScanStore } from "../server/src/remote/scan.js";
import { TunnelManager, validateTunnelTarget } from "../server/src/remote/tunnels.js";
import { buildNetworkVerdict, classifyReadiness, parseWifiSignal } from "../server/src/remote/verdict.js";
import { encodeVncPassword } from "../server/src/remote/vnc-password.js";
import { joinRemotePath, normalizeRemotePath, parentRemotePath, RemotePathError } from "../server/src/remote/winpath.js";
import type { SshGateway } from "../server/src/ssh/client.js";
import type { FriendHost } from "../server/src/types.js";

const host: FriendHost = {
  id: "host-1",
  name: "Alex",
  hostname: "ALEX-PC",
  zerotierIp: "10.241.0.10",
  sshUsername: "alex",
  sshPort: 22,
  sshKeyPath: "/tmp/missing-key",
  notes: "",
  routes: { lab: { host: "10.241.0.10", port: 22 }, grokbot: null },
  routeOverride: "inherit",
  primaryRoute: "lab",
  autoFailover: true,
};

describe("SFTP path validation", () => {
  it("normalizes Windows paths and rejects traversal", () => {
    expect(normalizeRemotePath("c:/Users/Alex/Downloads")).toBe("C:\\Users\\Alex\\Downloads");
    expect(normalizeRemotePath("C:\\")).toBe("C:\\");
    expect(parentRemotePath("C:\\Users\\Alex")).toBe("C:\\Users");
    expect(joinRemotePath("C:\\Temp", "notes.txt")).toBe("C:\\Temp\\notes.txt");
    expect(() => normalizeRemotePath("C:\\Users\\..\\Windows")).toThrow(RemotePathError);
    expect(() => normalizeRemotePath("/etc/passwd")).toThrow(RemotePathError);
    expect(() => joinRemotePath("C:\\Temp", "..\\secret")).toThrow(RemotePathError);
  });
});

describe("monitor bounds parser", () => {
  it("parses Screen.AllScreens lines and skips junk", () => {
    const monitors = parseMonitorBounds(`
# comment
\\\\.\\DISPLAY1|0|0|1920|1080|1
\\\\.\\DISPLAY2|1920|0|1280|1024|0
bad-line
DISPLAY3|x|0|100|100|0
`);
    expect(monitors).toHaveLength(2);
    expect(monitors[0]).toMatchObject({ id: "monitor-1", width: 1920, height: 1080, primary: true });
    expect(monitors[1]).toMatchObject({ id: "monitor-2", x: 1920, width: 1280, primary: false });
  });
});

describe("network verdict logic", () => {
  it("classifies Remote Desktop readiness and plain-English verdicts", () => {
    expect(classifyReadiness({ sshLatencyMs: 40, sshJitterMs: 8, sshMbps: 20 })).toBe("Smooth");
    expect(classifyReadiness({ sshLatencyMs: 120, sshJitterMs: 20, sshMbps: 3 })).toBe("Low-Quality Only");
    expect(classifyReadiness({ sshLatencyMs: 400, sshJitterMs: 80, sshMbps: 0.4 })).toBe("CLI Only");
    expect(classifyReadiness({ sshLatencyMs: 300, sshJitterMs: 40, sshMbps: 1.8 })).toBe("Relay / Low-Data OK");
    expect(classifyReadiness({ sshLatencyMs: 700, sshJitterMs: 20, sshMbps: 4 })).toBe("CLI Only");

    expect(
      buildNetworkVerdict({
        sshLatencyMs: 30,
        sshJitterMs: 5,
        sshMbps: 25,
        adapterType: "Wi-Fi",
        signalPercent: 28,
        gatewayReachable: true,
        internetReachable: true,
        dnsOk: true,
      }).verdict,
    ).toBe("Weak Wi-Fi signal — too far from router");

    expect(
      buildNetworkVerdict({
        sshLatencyMs: 30,
        sshJitterMs: 5,
        sshMbps: 25,
        adapterType: "Ethernet",
        signalPercent: null,
        gatewayReachable: true,
        internetReachable: false,
        dnsOk: false,
      }).verdict,
    ).toBe("Local link healthy — router/ISP has no internet");

    expect(
      buildNetworkVerdict({
        sshLatencyMs: 30,
        sshJitterMs: 5,
        sshMbps: 25,
        adapterType: "Ethernet",
        signalPercent: null,
        gatewayReachable: true,
        internetReachable: true,
        dnsOk: false,
      }).verdict,
    ).toBe("Internet OK — DNS is failing");

    expect(
      buildNetworkVerdict({
        sshLatencyMs: 30,
        sshJitterMs: 5,
        sshMbps: 25,
        adapterType: "Ethernet",
        signalPercent: null,
        gatewayReachable: true,
        internetReachable: true,
        dnsOk: true,
      }).verdict,
    ).toBe("Healthy link — ready for Remote Desktop");
  });

  it("parses Wi-Fi signal, SSID, and band", () => {
    const wifi = parseWifiSignal(`
    SSID                   : LabNet
    Signal                 : 82%
    Radio type             : 802.11ac
    Channel                : 36
`);
    expect(wifi.ssid).toBe("LabNet");
    expect(wifi.signalPercent).toBe(82);
    expect(wifi.band).toBe("5 GHz");
  });
});

describe("size scan helpers", () => {
  it("parses scan lines and supports cancel", () => {
    const item = parseScanLine("ITEM|Downloads|2048|dir", "C:\\Users\\Alex");
    expect(item).toEqual({ name: "Downloads", path: "C:\\Users\\Alex\\Downloads", bytes: 2048, kind: "dir" });
    const store = new SizeScanStore();
    const scan = store.create("host-1", "C:\\");
    store.addItem(scan.id, item!);
    const cancelled = store.cancel(scan.id);
    expect(cancelled?.status).toBe("cancelled");
  });
});

describe("VNC password encoding", () => {
  it("encodes an 8-byte session password as 16 hex chars", () => {
    const encoded = encodeVncPassword("Abcd1234");
    expect(encoded).toMatch(/^[0-9a-f]{16}$/);
    expect(encodeVncPassword("Abcd1234")).toBe(encoded);
  });
});

describe("LAN tunnel manager", () => {
  it("rejects public targets and validates ports", () => {
    expect(() => validateTunnelTarget("8.8.8.8", 80)).toThrow(/private or local/);
    expect(() => validateTunnelTarget("192.168.1.1", 0)).toThrow(/targetPort/);
    expect(validateTunnelTarget("192.168.1.1", 80)).toEqual({ targetIp: "192.168.1.1", targetPort: 80 });
  });

  it("opens, forwards, and cleans up a temporary local listener", async () => {
    const echo = net.createServer((socket) => {
      socket.on("data", (chunk) => socket.write(chunk));
    });
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", () => resolve()));
    const echoPort = (echo.address() as net.AddressInfo).port;

    const fakeConn = Object.assign(new EventEmitter(), {
      forwardOut(
        _srcIp: string,
        _srcPort: number,
        dstIp: string,
        dstPort: number,
        cb: (err: Error | undefined, stream: net.Socket) => void,
      ) {
        const stream = net.connect(dstPort, dstIp, () => cb(undefined, stream));
        stream.on("error", (err) => cb(err, stream));
      },
      end() {
        // Test double.
      },
    });

    const ssh = {
      connect: async () => ({ conn: fakeConn, route: "lab", endpointHost: "127.0.0.1", endpointPort: 22 }),
    } as unknown as SshGateway;

    const manager = new TunnelManager(ssh, "127.0.0.1", 18080, 18180, 400);
    const tunnel = await manager.open(host, "127.0.0.1", echoPort);
    expect(manager.list()).toHaveLength(1);
    expect(tunnel.localPort).toBeGreaterThanOrEqual(18080);

    const echoed = await new Promise<string>((resolve, reject) => {
      const client = net.connect(tunnel.localPort, "127.0.0.1", () => client.write("ping"));
      client.on("data", (chunk) => {
        resolve(chunk.toString("utf8"));
        client.end();
      });
      client.on("error", reject);
    });
    expect(echoed).toBe("ping");

    await manager.close(tunnel.id);
    expect(manager.list()).toHaveLength(0);
    await expect(
      new Promise((_, reject) => {
        const client = net.connect(tunnel.localPort, "127.0.0.1");
        client.on("error", reject);
        client.on("connect", () => {
          client.end();
          reject(new Error("tunnel port still open"));
        });
      }),
    ).rejects.toBeTruthy();

    const idle = await manager.open(host, "127.0.0.1", echoPort);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(manager.get(idle.id)).toBeUndefined();

    await manager.closeAll();
    await new Promise<void>((resolve) => echo.close(() => resolve()));
  });

  it("survives a dead reverse tunnel: refused or throwing forwardOut only drops that client socket", async () => {
    let calls = 0;
    const fakeConn = Object.assign(new EventEmitter(), {
      forwardOut(_srcIp: string, _srcPort: number, _dstIp: string, _dstPort: number, cb: (err: Error | undefined) => void) {
        calls += 1;
        if (calls === 1) {
          setImmediate(() => cb(new Error("(SSH) Channel open failure: connect failed: No route to host")));
          return;
        }
        throw new Error("Not connected");
      },
      end() {
        // Test double.
      },
    });
    const ssh = {
      connect: async () => ({ conn: fakeConn, route: "lab", endpointHost: "127.0.0.1", endpointPort: 22 }),
    } as unknown as SshGateway;
    const manager = new TunnelManager(ssh, "127.0.0.1", 18190, 18290, 10_000);
    const tunnel = await manager.open(host, "192.168.1.1", 80);

    const dropped = () =>
      new Promise<void>((resolve, reject) => {
        const client = net.connect(tunnel.localPort, "127.0.0.1", () => {
          client.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        });
        const timer = setTimeout(() => {
          client.destroy();
          reject(new Error("tunnel HTTP proxy did not respond"));
        }, 3000);
        client.on("data", () => {
          clearTimeout(timer);
          client.end();
          resolve();
        });
        client.on("error", () => {
          clearTimeout(timer);
          resolve();
        });
        client.on("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    await dropped();
    await dropped();
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(manager.get(tunnel.id)?.status).toBe("active");

    fakeConn.emit("close");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(manager.get(tunnel.id)?.status).toBe("active");
  });
});
