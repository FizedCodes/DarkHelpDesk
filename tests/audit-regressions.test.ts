import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_MIXER } from "../client/src/components/AudioMixer.js";
import { formatLiveStats, vncCodecLabel, vncLiveStats, webrtcViewerUsesCrop } from "../client/src/desktopUi.js";
import { VIEWER_REPLACED_MESSAGE } from "../client/src/webrtcReconnect.js";
import { LOAD_QUERY_SCRIPT, PROCESS_QUERY_SCRIPT } from "../server/src/processes/script.js";
import { execCommand, powershellCommand } from "../server/src/ssh/client.js";
import { killRemoteRunScript, leakWarningNeeded, ORPHAN_REAPER_INTERVAL_MS } from "../server/src/ssh/reaper.js";
import { SSH_LONG_WAIT_MS, SSH_MAX_CONN_CHANNELS, SSH_QUICK_WAIT_MS } from "../server/src/ssh/channel-pool.js";
import { createFakeConn } from "./fake-ssh.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("audit regression fixes", () => {
  it("kills the tagged remote process tree after a Lab-side timeout", async () => {
    const conn = createFakeConn((script) => {
      if (script.includes("Start-Sleep")) return "hang";
      if (script.includes("DHD_KILLED=")) return { stdout: "DHD_KILLED=1\n" };
      return { stdout: "" };
    });
    const remote = powershellCommand("Start-Sleep 60");
    await expect(execCommand(conn, remote, { timeoutMs: 40 })).rejects.toThrow(/timed out/);
    expect(conn.scripts.some((script) => script.includes(remote.runId ?? "missing") && script.includes("Stop-Process"))).toBe(true);
    expect(killRemoteRunScript(remote.runId ?? "DHD-x")).toContain("OperationTimeoutSec");
  });

  it("wraps process and load CIM queries with OperationTimeoutSec", () => {
    expect(PROCESS_QUERY_SCRIPT).toContain("OperationTimeoutSec");
    expect(LOAD_QUERY_SCRIPT).toContain("OperationTimeoutSec");
    expect(PROCESS_QUERY_SCRIPT).not.toMatch(/Get-CimInstance(?![^\n]*OperationTimeoutSec)/);
    expect(LOAD_QUERY_SCRIPT).not.toMatch(/Get-CimInstance(?![^\n]*OperationTimeoutSec)/);
  });

  it("prefers streamer stats when a WebRTC session is active and returns partial errors", async () => {
    const routes = await readFile(path.join(root, "server/src/processes/routes.ts"), "utf8");
    expect(routes).toContain("loadFromStreamer");
    expect(routes).toContain("processesFromStreamer");
    expect(routes).toContain("queryStreamerControl");
    expect(routes).toContain("partial: true");
    expect(routes).toContain("timeoutMs: 20_000");
    const webrtc = await readFile(path.join(root, "server/src/remote/webrtc.ts"), "utf8");
    expect(webrtc).toContain('type: "stats" | "processes"');
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    expect(session).toContain('case "stats":');
    expect(session).toContain("hoststats.SampleLoad()");
    expect(session).toContain("hoststats.SampleProcesses()");
  });

  it("marks WebRTC and VNC live only after the first frame and resets stats", async () => {
    const session = (await readFile(path.join(root, "client/src/webrtcSession.ts"), "utf8")).replaceAll("\r\n", "\n");
    expect(session).toContain("if (!live) markLive(transport)");
    expect(session).toContain("channel.onopen = () => {\n    transport = \"webrtc\";\n    options.onTransport?.(\"webrtc\");\n    requestKeyframe();\n    options.onControlOpen?.();\n  }");
    expect(session).not.toContain('channel.onopen = () => markLive("webrtc")');
    expect(session).toContain("firstFrameKeyframeTimer");
    expect(session).toContain("received");
    expect(session).toContain("decodeErrors");
    const page = await readFile(path.join(root, "client/src/pages/DesktopPage.tsx"), "utf8");
    expect(page).toContain("Waiting for first VNC frame");
    expect(page).toContain("if (!frame) return;");
    expect(page).toContain("setLiveStats(null)");
    expect(page).toContain("vncLiveStats");
    expect(webrtcViewerUsesCrop("vnc")).toBe(false);
    expect(vncCodecLabel(6)).toBe("VNC/Tight");
    expect(vncCodecLabel(2)).toBe("VNC/JPEG");
    expect(vncLiveStats(30, 125_000, 1000, 6).codec).toBe("VNC/Tight");
    expect(formatLiveStats(12, 1.5, "H.264", { received: 10, decoded: 9, decodeErrors: 1 })).toContain("rx 10");
  });

  it("falls video back to the websocket relay instead of dropping frames", async () => {
    const bridge = await readFile(path.join(root, "server/src/remote/webrtc-bridge.ts"), "utf8");
    expect(bridge).toContain("enableWsRelay()");
    expect(bridge).toContain("if (!(dataChannelOpen && channel?.readyState === \"open\"))");
    expect(bridge).toContain('writeStreamer({ type: "keyframe" })');
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    expect(session).toContain("video mon=%d captured=%d encoded=%d sent=%d dropped=%d bytes=%d");
    expect(session).toContain("requestAllKeyframes()");
  });

  it("emits console ready only after the shell channel opens", async () => {
    const source = await readFile(path.join(root, "server/src/console.ts"), "utf8");
    const waiting = source.indexOf("Waiting for channel");
    const open = source.indexOf("await openShell");
    const ready = source.indexOf("Shell ready");
    expect(waiting).toBeGreaterThan(-1);
    expect(open).toBeGreaterThan(waiting);
    expect(ready).toBeGreaterThan(open);
  });

  it("reconnects LAN tunnels and returns a visible preview error page", async () => {
    const tunnels = await readFile(path.join(root, "server/src/remote/tunnels.ts"), "utf8");
    const proxy = await readFile(path.join(root, "server/src/remote/proxy.ts"), "utf8");
    expect(tunnels).toContain("async reconnect");
    expect(tunnels).toContain("ensureConn");
    expect(proxy).toContain("tunnels.reconnect");
    expect(proxy).toContain("Tunnel preview unavailable");
    expect(proxy).toContain("Timed out waiting for a tunnel channel");
  });

  it("runs the orphan reaper periodically and surfaces leak warnings", async () => {
    expect(ORPHAN_REAPER_INTERVAL_MS).toBe(120_000);
    expect(leakWarningNeeded(9, 0)).toBe(true);
    expect(leakWarningNeeded(2, 1)).toBe(true);
    expect(leakWarningNeeded(2, 0)).toBe(false);
    const client = await readFile(path.join(root, "server/src/ssh/client.ts"), "utf8");
    expect(client).toContain("armPeriodicReap");
    expect(client).toContain("ORPHAN_REAPER_INTERVAL_MS");
    const fleet = await readFile(path.join(root, "client/src/pages/FleetPage.tsx"), "utf8");
    expect(fleet).toContain("leakWarning");
    expect(fleet).toContain("Process leak");
    expect(fleet).not.toContain("friend PC");
  });

  it("defaults mic capture on and keeps the DSP order high-pass, AGC, isolation, gate", async () => {
    expect(DEFAULT_MIXER.captureMic).toBe(true);
    const wasapi = await readFile(path.join(root, "streamer/internal/audio/wasapi_windows.go"), "utf8");
    const dsp = await readFile(path.join(root, "streamer/internal/audio/rnnoise.go"), "utf8");
    expect(wasapi).toContain("ProcessMicDSP");
    const body = dsp.slice(dsp.indexOf("func ProcessMicDSP"));
    const hp = body.indexOf("iso.Highpass(mic)");
    const agc = body.indexOf("proc.ProcessMic(src");
    const iso = body.indexOf("ApplyVoiceIsolation");
    const gate = body.indexOf("proc.ApplyGate");
    expect(hp).toBeGreaterThan(-1);
    expect(agc).toBeGreaterThan(hp);
    expect(iso).toBeGreaterThan(agc);
    expect(gate).toBeGreaterThan(iso);
    expect(dsp).toContain("MicEffectsBypass");
    const isolate = await readFile(path.join(root, "streamer/internal/audio/isolate.go"), "utf8");
    expect(isolate).toContain("isolateHPHz       = 150.0");
    expect(isolate).toContain("isolateFloor      = 0.02");
    expect(isolate).toContain("isolateOverSub    = 2.2");
  });

  it("budgets 8 channels per SSH connection and opens another connection when a lane is full", async () => {
    expect(SSH_MAX_CONN_CHANNELS).toBe(8);
    expect(SSH_QUICK_WAIT_MS).toBe(15_000);
    expect(SSH_LONG_WAIT_MS).toBe(20_000);
    const client = await readFile(path.join(root, "server/src/ssh/client.ts"), "utf8");
    expect(client).toContain("this.channels.hasCapacity(pooled.connKey, lane)");
    expect(client).toContain("this.openPooled(host)");
  });

  it("lets a second desktop viewer take over with a clear notice", async () => {
    expect(VIEWER_REPLACED_MESSAGE).toBe("Another viewer took over this session");
    const bridge = await readFile(path.join(root, "server/src/remote/bridge.ts"), "utf8");
    const webrtc = await readFile(path.join(root, "server/src/remote/webrtc-bridge.ts"), "utf8");
    expect(bridge).toContain("VIEWER_REPLACED_MESSAGE");
    expect(webrtc).toContain("Another viewer took over this session");
    const session = await readFile(path.join(root, "streamer/internal/session/session.go"), "utf8");
    expect(session).toContain("Another viewer took over this session");
  });
});
