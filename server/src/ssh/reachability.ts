import { execFile } from "node:child_process";
import { promisify } from "node:util";
import net from "node:net";

const execFileAsync = promisify(execFile);

export function icmpPingArgs(ip: string, platform = process.platform): string[] {
  if (platform === "win32") return ["-n", "1", "-w", "1500", ip];
  return ["-c", "1", "-W", "2", ip];
}

export async function icmpPing(
  ip: string,
  timeoutMs = 2000,
): Promise<{ online: boolean; latencyMs: number | null; error: string | null }> {
  const started = Date.now();
  try {
    await execFileAsync("ping", icmpPingArgs(ip), { timeout: timeoutMs, killSignal: "SIGKILL" });
    return { online: true, latencyMs: Date.now() - started, error: null };
  } catch (err) {
    return { online: false, latencyMs: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Periodic reachability: ICMP first, TCP port check only if ping fails. */
export async function reachabilityProbe(
  host: string,
  port: number,
  timeoutMs: number,
  ping: typeof icmpPing = icmpPing,
): Promise<{ online: boolean; latencyMs: number | null; error: string | null; via: "icmp" | "tcp" }> {
  const icmp = await ping(host, Math.max(timeoutMs, 1500));
  if (icmp.online) return { ...icmp, via: "icmp" };
  const tcp = await tcpPortCheck(host, port, timeoutMs);
  return { ...tcp, via: "tcp" };
}

function tcpPortCheck(host: string, port: number, timeoutMs: number): Promise<{ online: boolean; latencyMs: number | null; error: string | null }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (online: boolean, error: string | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ online, latencyMs: online ? Date.now() - started : null, error });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true, null));
    socket.once("timeout", () => finish(false, "TCP probe timed out"));
    socket.on("error", (err) => finish(false, err.message));
  });
}
