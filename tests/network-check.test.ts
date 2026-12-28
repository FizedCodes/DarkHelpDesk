import net from "node:net";
import { describe, expect, it } from "vitest";
import {
  INSPECT_SCRIPT,
  INSPECT_WATCHDOG_MS,
  internetMbpsFromCurlOutput,
  internetMbpsFromCurlTiming,
  measureTcpLatencySamples,
  parseCurlSpeedOutput,
  parseInternetMbps,
  sftpBenchmarkBytes,
  summarizeLatencySamples,
  tcpConnectRttMs,
} from "../server/src/remote/network.js";

function listenTcp(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.end();
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to bind test port"));
        return;
      }
      resolve({
        port: address.port,
        close: () =>
          new Promise((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}

describe("network check speed, ping, and inspect watchdog", () => {
  it("parses curl.exe speed using transfer time after time_starttransfer", () => {
    expect(parseCurlSpeedOutput("25000000 0.180000 0.380000")).toEqual({
      bytes: 25_000_000,
      timeStartTransfer: 0.18,
      timeTotal: 0.38,
    });
    expect(internetMbpsFromCurlTiming(25_000_000, 0.18, 0.38)).toBe(1000);
    expect(internetMbpsFromCurlOutput("25000000 0.180000 0.380000\n")).toBe(1000);
    const includingHandshake = Number((((25_000_000 * 8) / 1_000_000) / 0.38).toFixed(2));
    expect(internetMbpsFromCurlOutput("25000000 0.180000 0.380000")).toBeGreaterThan(includingHandshake);
    expect(internetMbpsFromCurlTiming(25_000_000, 0.37, 0.38)).toBe(4000);
    expect(parseCurlSpeedOutput("curl: (28) Operation timed out")).toBeNull();
  });

  it("parses CURL_SPEED from the Mainframe curl.exe sample as about 253.87 Mbps", () => {
    expect(internetMbpsFromCurlOutput("25000000 0.336363 1.124156")).toBe(253.87);
    expect(parseInternetMbps("ADAPTER_TYPE=Ethernet\nCURL_SPEED=25000000 0.336363 1.124156\n")).toBe(253.87);
    expect(parseInternetMbps("INET_MBPS=14.9")).toBe(14.9);
  });

  it("computes TCP RTT average and jitter from sequential samples", async () => {
    expect(summarizeLatencySamples([2, 4, 3, 5])).toEqual({ latencyMs: 3.5, jitterMs: 1.7 });
    expect(summarizeLatencySamples([1.2])).toEqual({ latencyMs: 1.2, jitterMs: 0 });

    const server = await listenTcp();
    try {
      const sample = await tcpConnectRttMs("127.0.0.1", server.port);
      expect(sample).not.toBeNull();
      expect(sample ?? 999).toBeLessThan(120);
      const samples = await measureTcpLatencySamples("127.0.0.1", server.port, 4);
      expect(samples).toHaveLength(4);
      const summary = summarizeLatencySamples(samples ?? []);
      expect(summary.latencyMs).toBeLessThan(120);
      expect(summary.jitterMs).toBeGreaterThanOrEqual(0);
    } finally {
      await server.close();
    }

    expect(await tcpConnectRttMs("127.0.0.1", 1, 200)).toBeNull();
    expect(await measureTcpLatencySamples("127.0.0.1", 1, 4)).toBeNull();
  });

  it("arms a 25s inspect watchdog that self-exits and always uses a 2 MB SFTP payload", () => {
    expect(INSPECT_WATCHDOG_MS).toBe(25_000);
    expect(INSPECT_SCRIPT).toContain("System.Threading.Timer");
    expect(INSPECT_SCRIPT).toContain("[Environment]::Exit(124)");
    expect(INSPECT_SCRIPT).toContain("25000");
    expect(INSPECT_SCRIPT).toContain("$watchdog.Dispose()");
    expect(INSPECT_SCRIPT).toContain("} finally {");
    expect(INSPECT_SCRIPT).toContain("curl.exe -s -L --max-time 6 -o NUL -w '%{size_download} %{time_starttransfer} %{time_total}'");
    expect(INSPECT_SCRIPT).toContain("https://speed.cloudflare.com/__down?bytes=25000000");
    expect(INSPECT_SCRIPT).toContain("CURL_SPEED=");
    expect(INSPECT_SCRIPT).not.toContain("Convert-CurlMbps");
    expect(INSPECT_SCRIPT).toContain("bytes=10000000");
    expect(INSPECT_SCRIPT).not.toContain("bytes=1500000");
    expect(INSPECT_SCRIPT).not.toContain("Invoke-WebRequest");
    expect(sftpBenchmarkBytes()).toBe(2 * 1024 * 1024);
    expect(sftpBenchmarkBytes(true)).toBe(512 * 1024);
  });
});
