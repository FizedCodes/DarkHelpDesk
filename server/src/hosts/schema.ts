import { z } from "zod";
import { isPrivateLanIp, isTailscaleIp } from "../lanDiscovery.js";
import type { ConnectionMode, FriendHost, HostRouteOverride, RouteEndpoint, SshRouteId } from "../types.js";

const octet = "(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)";
export const ZEROTIER_IP_RE = new RegExp(`^10\\.241\\.${octet}\\.${octet}$`);

const hostnameRe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const usernameRe = /^[A-Za-z0-9._\\-][A-Za-z0-9 ._\-\\]{0,63}$/;
const routeHostRe = /^(?:localhost|(?:[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?)|(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3})|(?:[0-9A-Fa-f:]+))$/;

export function isIpv6Address(value: string): boolean {
  return value.includes(":") && /^[0-9A-Fa-f:]+$/.test(value);
}

const routeEndpointSchema = z.object({
  host: z.string().trim().min(1).max(253).regex(routeHostRe, "Route host contains invalid characters"),
  port: z.coerce.number().int().min(1).max(65535),
});

const optionalRouteSchema = z
  .union([routeEndpointSchema, z.null(), z.undefined()])
  .optional()
  .transform((value) => value ?? null);

export const hostInputSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    hostname: z.string().trim().min(1).max(63).regex(hostnameRe, "Hostname contains invalid characters"),
    zerotierIp: z.string().trim().min(1).max(64),
    sshUsername: z.string().trim().min(1).max(64).regex(usernameRe, "SSH username contains invalid characters"),
    sshPort: z.coerce.number().int().min(1).max(65535).default(22),
    sshKeyPath: z.string().trim().min(1).max(500),
    notes: z.string().max(2000).default(""),
    connectionMode: z.enum(["zerotier", "lan", "tailscale", "ipv6"]).optional().default("zerotier"),
    machineId: z.string().trim().max(80).optional(),
    lanExpiryDays: z.union([z.coerce.number().int().min(1).max(365), z.null()]).optional(),
    lastConnectedAt: z
      .union([z.string().trim().max(40).regex(/^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/), z.null()])
      .optional(),
    routes: z
      .object({
        lab: routeEndpointSchema.optional(),
        grokbot: optionalRouteSchema,
      })
      .optional(),
    routeOverride: z.enum(["inherit", "auto", "grokbot", "lab"]).default("inherit"),
    primaryRoute: z.enum(["grokbot", "lab"]).default("lab"),
    autoFailover: z.boolean().default(true),
    hidden: z.boolean().optional().default(false),
  })
  .superRefine((value, ctx) => {
    const mode = value.connectionMode ?? "zerotier";
    if (mode === "zerotier" && !ZEROTIER_IP_RE.test(value.zerotierIp)) {
      ctx.addIssue({ code: "custom", path: ["zerotierIp"], message: "ZeroTier IP must be in 10.241.0.0/16" });
    }
    if (mode === "lan" && !isPrivateLanIp(value.zerotierIp)) {
      ctx.addIssue({ code: "custom", path: ["zerotierIp"], message: "LAN IP must be a private IPv4 address" });
    }
    if (mode === "tailscale" && !isTailscaleIp(value.zerotierIp)) {
      ctx.addIssue({ code: "custom", path: ["zerotierIp"], message: "Tailscale IP must be in 100.64.0.0/10" });
    }
    if (mode === "ipv6" && !isIpv6Address(value.zerotierIp)) {
      ctx.addIssue({ code: "custom", path: ["zerotierIp"], message: "IPv6 address is required for an IPv6-only PC" });
    }
  })
  .transform((value) => normalizeHostInput(value));

export const hostSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
  })
  .and(hostInputSchema);

export const hostsFileSchema = z.object({
  hosts: z.array(hostSchema),
});

export type HostInput = Omit<FriendHost, "id">;

export function parseHostInput(input: unknown): HostInput {
  return hostInputSchema.parse(input);
}

export function parseHostsFile(input: unknown): FriendHost[] {
  return hostsFileSchema.parse(input).hosts;
}

export function normalizeHostInput(value: {
  name: string;
  hostname: string;
  zerotierIp: string;
  sshUsername: string;
  sshPort: number;
  sshKeyPath: string;
  notes: string;
  connectionMode?: ConnectionMode;
  machineId?: string;
  lanExpiryDays?: number | null;
  lastConnectedAt?: string | null;
  routes?: {
    lab?: RouteEndpoint;
    grokbot?: RouteEndpoint | null;
  };
  routeOverride: HostRouteOverride;
  primaryRoute: SshRouteId;
  autoFailover: boolean;
  hidden?: boolean;
}): HostInput {
  const lab = value.routes?.lab ?? { host: value.zerotierIp, port: value.sshPort };
  const grokbot = value.routes?.grokbot ?? null;
  const connectionMode = value.connectionMode ?? "zerotier";
  const lanExpiryDays = value.lanExpiryDays ?? (connectionMode === "lan" ? 30 : undefined);
  return {
    name: value.name,
    hostname: value.hostname,
    zerotierIp: value.zerotierIp,
    sshUsername: value.sshUsername,
    sshPort: value.sshPort,
    sshKeyPath: value.sshKeyPath,
    notes: value.notes,
    connectionMode,
    machineId: value.machineId?.trim() || undefined,
    lanExpiryDays,
    lastConnectedAt: value.lastConnectedAt ?? undefined,
    routes: { lab, grokbot },
    routeOverride: value.routeOverride,
    primaryRoute: value.primaryRoute,
    autoFailover: value.autoFailover,
    hidden: value.hidden ?? false,
  };
}
