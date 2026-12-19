import net from "node:net";

export interface Socks5Target {
  host: string;
  port: number;
}

export class Socks5Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Socks5Error";
  }
}

type FlowingSocket = net.Socket & {
  readableFlowing?: boolean | null;
  _readableState?: { flowing: boolean | null };
};

/**
 * Node 26 can leave `readableFlowing` as `null` after SOCKS5 handshake
 * listeners are removed. ssh2 then pauses/resumes the socket and never
 * sees the SSH banner, so the session stalls. Reset to the initial
 * undecided flowing state and pause until the next consumer attaches.
 */
export function handoffSocksSocket(socket: net.Socket): net.Socket {
  const flowing = socket as FlowingSocket;
  // Pause just long enough to keep leftover SSH bytes buffered, then restore
  // the initial undecided state. Leaving flowing=false would stop the next
  // 'data' listener (ssh2, probes, tests) from auto-resuming on Node 26.
  socket.pause();
  if (flowing._readableState) {
    flowing._readableState.flowing = null;
  }
  try {
    flowing.readableFlowing = null;
  } catch {
    // Some Node builds expose readableFlowing as a getter only.
  }
  return socket;
}

/**
 * Opens a TCP socket through a SOCKS5 proxy using the CONNECT command and
 * no-auth. The returned socket is already past the handshake and can be
 * passed to ssh2 as `sock`.
 */
export function socks5Connect(
  proxy: Socks5Target,
  dest: Socks5Target,
  timeoutMs = 15000,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    let settled = false;
    let buffer = Buffer.alloc(0);
    let stage: "greeting" | "connect" = "greeting";

    const finish = (err: Error | null, result?: net.Socket) => {
      if (settled) return;
      settled = true;
      socket.setTimeout(0);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("timeout", onTimeout);
      socket.removeListener("close", onClose);
      if (err) {
        socket.destroy();
        reject(err instanceof Socks5Error ? err : new Socks5Error(err.message));
        return;
      }
      resolve(handoffSocksSocket(result ?? socket));
    };

    const onError = (err: Error) => finish(err);
    const onTimeout = () => finish(new Socks5Error("SOCKS5 handshake timed out"));
    const onClose = () => finish(new Socks5Error("SOCKS5 proxy closed the connection"));

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        if (stage === "greeting") {
          if (buffer.length < 2) return;
          if (buffer[0] !== 0x05) {
            finish(new Socks5Error("SOCKS5 proxy returned an unexpected version"));
            return;
          }
          if (buffer[1] !== 0x00) {
            finish(new Socks5Error("SOCKS5 proxy requires authentication"));
            return;
          }
          buffer = buffer.subarray(2);
          stage = "connect";
          socket.write(buildConnectRequest(dest));
        }
        if (stage === "connect") {
          const parsed = parseConnectReply(buffer);
          if (!parsed) return;
          if (parsed.reply !== 0x00) {
            finish(new Socks5Error(`SOCKS5 CONNECT failed (${socksReplyLabel(parsed.reply)})`));
            return;
          }
          const leftover = buffer.subarray(parsed.consumed);
          if (leftover.length > 0) socket.unshift(leftover);
          finish(null, socket);
        }
      } catch (err) {
        finish(err instanceof Error ? err : new Socks5Error(String(err)));
      }
    };

    socket.setTimeout(timeoutMs);
    socket.once("error", onError);
    socket.once("timeout", onTimeout);
    socket.once("close", onClose);
    socket.on("data", onData);
    socket.once("connect", () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });
  });
}

export function buildConnectRequest(dest: Socks5Target): Buffer {
  const ipv4 = parseIpv4(dest.host);
  if (ipv4) {
    const req = Buffer.alloc(10);
    req[0] = 0x05;
    req[1] = 0x01;
    req[2] = 0x00;
    req[3] = 0x01;
    ipv4.copy(req, 4);
    req.writeUInt16BE(dest.port, 8);
    return req;
  }
  const host = Buffer.from(dest.host, "utf8");
  if (host.length === 0 || host.length > 255) {
    throw new Socks5Error("SOCKS5 destination host is invalid");
  }
  const req = Buffer.alloc(7 + host.length);
  req[0] = 0x05;
  req[1] = 0x01;
  req[2] = 0x00;
  req[3] = 0x03;
  req[4] = host.length;
  host.copy(req, 5);
  req.writeUInt16BE(dest.port, 5 + host.length);
  return req;
}

export function parseConnectReply(buffer: Buffer): { reply: number; consumed: number } | null {
  if (buffer.length < 4) return null;
  if (buffer[0] !== 0x05) {
    throw new Socks5Error("SOCKS5 CONNECT reply has an unexpected version");
  }
  const atyp = buffer[3];
  let addrLen = 0;
  if (atyp === 0x01) addrLen = 4;
  else if (atyp === 0x04) addrLen = 16;
  else if (atyp === 0x03) {
    if (buffer.length < 5) return null;
    addrLen = 1 + buffer[4];
  } else {
    throw new Socks5Error("SOCKS5 CONNECT reply has an unknown address type");
  }
  const consumed = 4 + addrLen + 2;
  if (buffer.length < consumed) return null;
  return { reply: buffer[1], consumed };
}

function parseIpv4(host: string): Buffer | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const bytes = parts.map((part) => Number(part));
  if (bytes.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return null;
  return Buffer.from(bytes);
}

function socksReplyLabel(code: number): string {
  switch (code) {
    case 0x01:
      return "general failure";
    case 0x02:
      return "not allowed";
    case 0x03:
      return "network unreachable";
    case 0x04:
      return "host unreachable";
    case 0x05:
      return "connection refused";
    case 0x06:
      return "TTL expired";
    case 0x07:
      return "command not supported";
    case 0x08:
      return "address type not supported";
    default:
      return `code ${code}`;
  }
}
