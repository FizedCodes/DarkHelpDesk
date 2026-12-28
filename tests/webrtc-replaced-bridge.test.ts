import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { encodeJson } from "../server/src/remote/webrtc-protocol.js";

const streams: PassThrough[] = [];

vi.mock("../server/src/ssh/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/src/ssh/client.js")>();
  return {
    ...actual,
    openLoopbackForward: async () => {
      const stream = new PassThrough();
      streams.push(stream);
      return stream;
    },
  };
});

const { attachWebrtcBridge, createWebrtcWss, replaceActiveViewer, upgradeWebrtc, VIEWER_REPLACED_CODE } = await import(
  "../server/src/remote/webrtc-bridge.js"
);
const { AuthService } = await import("../server/src/auth.js");

describe("WebRTC viewer replacement close 4009", () => {
  afterEach(() => {
    streams.length = 0;
  });

  it("closes the previous browser socket with 4009 when a second viewer attaches", async () => {
    const harness = await startBridge();
    const first = await openViewer(harness.port);
    const second = await openViewer(harness.port);
    const closed = await waitClose(first.socket);
    expect(closed.code).toBe(VIEWER_REPLACED_CODE);
    expect(first.messages.some((item) => item.includes('"type":"replaced"'))).toBe(true);
    expect(second.socket.readyState).toBe(WebSocket.OPEN);
    second.socket.close();
    await harness.close();
  });

  it("forwards streamer replaced JSON and close code 4009 instead of a generic drop", async () => {
    const harness = await startBridge();
    const viewer = await openViewer(harness.port);
    await waitFor(() => streams.length === 1);
    streams[0]!.write(encodeJson({ type: "replaced", reason: "Taken over by another viewer" }));
    const closed = await waitClose(viewer.socket);
    expect(closed.code).toBe(4009);
    expect(closed.reason).toContain("replaced by another viewer");
    expect(viewer.messages.some((item) => item.includes('"type":"replaced"'))).toBe(true);
    await harness.close();
  });

  it("keeps a normal tunnel drop on a generic close so the client can auto-reconnect", async () => {
    const harness = await startBridge();
    const viewer = await openViewer(harness.port);
    await waitFor(() => streams.length === 1);
    streams[0]!.end();
    const closed = await waitClose(viewer.socket);
    expect(closed.code).not.toBe(4009);
    await harness.close();
  });
});

describe("replaceActiveViewer helper", () => {
  it("sends replaced and closes the older socket with 4009", () => {
    const sent: string[] = [];
    let closed: { code?: number; reason?: string } | null = null;
    const previous = {
      OPEN: 1,
      readyState: 1,
      send: (payload: string) => {
        sent.push(payload);
      },
      close: (code?: number, reason?: string) => {
        closed = { code, reason };
      },
    };
    const next = { OPEN: 1, readyState: 1, send: () => undefined, close: () => undefined };
    replaceActiveViewer("sess-replace", previous as never);
    replaceActiveViewer("sess-replace", next as never);
    expect(sent[0]).toContain('"type":"replaced"');
    expect(closed).toEqual({ code: 4009, reason: "replaced by another viewer" });
  });
});

async function startBridge() {
  const server = createServer();
  const wss = createWebrtcWss();
  const auth = new AuthService("", "test-secret");
  const sessions = {
    get: (id: string) => (id === "sess-1" ? { id, conn: {} } : undefined),
    markAttached: () => undefined,
    stop: async () => undefined,
    recoverConnection: async () => undefined,
  };
  attachWebrtcBridge(wss, auth, sessions as never);
  server.on("upgrade", (req, socket, head) => {
    upgradeWebrtc(wss, req, socket, head);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing listen port");
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        wss.close();
        server.close(() => resolve());
      }),
  };
}

async function openViewer(port: number) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/webrtc?sessionId=sess-1`);
  const messages: string[] = [];
  socket.on("message", (data, isBinary) => {
    if (!isBinary) messages.push(String(data));
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  await waitFor(() => messages.some((item) => item.includes('"hello"')));
  return { socket, messages };
}

function waitClose(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for socket close")), 4000);
    socket.once("close", (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: String(reason) });
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}
