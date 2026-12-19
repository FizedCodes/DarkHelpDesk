export type ForwardProtocol = "TCP" | "UDP" | "BOTH";

export const ZEROTIER_PEER_CIDR = "10.241.0.0/16";
export const LAB_ZEROTIER_HINT = "10.241.72.0";
export const PEER_BLOCK_RULE = "DarkTech-ZeroTier-Block-Peers";
export const COOP_RULE_PREFIX = "DarkHelpDesk-Coop-";
export const LAB_FORWARD_PREFIX = "DarkHelpDesk-LabFwd-";

export const FORWARD_PRESETS = [
  { id: "minecraft", label: "Minecraft", port: 25565, protocol: "BOTH" as const },
  { id: "jellyfin-http", label: "Jellyfin HTTP", port: 8096, protocol: "TCP" as const },
  { id: "jellyfin-https", label: "Jellyfin HTTPS", port: 8920, protocol: "TCP" as const },
] as const;

export interface PortForwardRule {
  id: string;
  label: string;
  port: number;
  protocol: ForwardProtocol;
  enabled: boolean;
  targetHost: string;
  targetPort: number;
}

export interface CoopSession {
  id: string;
  hostId: string;
  hostName: string;
  hostname: string;
  port: number;
  protocol: ForwardProtocol;
  createdAt: string;
}

export interface ServerToolsState {
  forwards: PortForwardRule[];
  coop: CoopSession[];
}

export class ServerToolsValidationError extends Error {
  status = 400;
  constructor(message: string) {
    super(message);
    this.name = "ServerToolsValidationError";
  }
}

export function parseProtocol(value: unknown): ForwardProtocol {
  const raw = String(value ?? "").trim().toUpperCase();
  if (raw === "TCP" || raw === "UDP" || raw === "BOTH") return raw;
  throw new ServerToolsValidationError("protocol must be TCP, UDP, or BOTH");
}

export function parsePort(value: unknown): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ServerToolsValidationError("port must be an integer between 1 and 65535");
  }
  return port;
}

export function parseLabel(value: unknown, fallback: string): string {
  const label = String(value ?? "").trim() || fallback;
  if (label.length > 64) throw new ServerToolsValidationError("label must be 64 characters or fewer");
  if (!/^[\w .:+#()-]+$/.test(label)) {
    throw new ServerToolsValidationError("label contains unsupported characters");
  }
  return label;
}

export function validateForwardInput(input: {
  label?: unknown;
  port?: unknown;
  protocol?: unknown;
  targetHost?: unknown;
  targetPort?: unknown;
  enabled?: unknown;
}): Omit<PortForwardRule, "id"> {
  const port = parsePort(input.port);
  const protocol = parseProtocol(input.protocol ?? "TCP");
  const targetPort = input.targetPort === undefined || input.targetPort === "" ? port : parsePort(input.targetPort);
  const targetHost = String(input.targetHost ?? "127.0.0.1").trim() || "127.0.0.1";
  if (!/^(127\.0\.0\.1|localhost|host\.docker\.internal)$/i.test(targetHost) && !/^10\.241\.\d{1,3}\.\d{1,3}$/.test(targetHost)) {
    throw new ServerToolsValidationError("targetHost must be localhost, host.docker.internal, or a 10.241.x.x address");
  }
  return {
    label: parseLabel(input.label, `Port ${port}`),
    port,
    protocol,
    enabled: input.enabled === undefined ? true : Boolean(input.enabled),
    targetHost,
    targetPort,
  };
}

export function validateCoopInput(input: { hostId?: unknown; port?: unknown; protocol?: unknown }): {
  hostId: string;
  port: number;
  protocol: ForwardProtocol;
} {
  const hostId = String(input.hostId ?? "").trim();
  if (!hostId) throw new ServerToolsValidationError("hostId is required");
  return {
    hostId,
    port: parsePort(input.port),
    protocol: parseProtocol(input.protocol ?? "BOTH"),
  };
}

export function protocolsOf(protocol: ForwardProtocol): Array<"TCP" | "UDP"> {
  return protocol === "BOTH" ? ["TCP", "UDP"] : [protocol];
}

export function coopRuleName(sessionId: string, protocol: "TCP" | "UDP", port: number): string {
  return `${COOP_RULE_PREFIX}${sessionId.slice(0, 8)}-${protocol}-${port}`;
}

export function complementaryPortRanges(openPorts: number[]): Array<{ start: number; end: number }> {
  const unique = [...new Set(openPorts.filter((port) => port >= 1 && port <= 65535))].sort((a, b) => a - b);
  const ranges: Array<{ start: number; end: number }> = [];
  let cursor = 1;
  for (const port of unique) {
    if (port > cursor) ranges.push({ start: cursor, end: port - 1 });
    cursor = port + 1;
  }
  if (cursor <= 65535) ranges.push({ start: cursor, end: 65535 });
  return ranges;
}
