import type { ConnectionMode } from "./types";

export interface LanExpiryHost {
  connectionMode?: ConnectionMode;
  lanExpiryDays?: number;
  lastConnectedAt?: string | null;
}

export interface LanExpiryBadgeInfo {
  label: string;
  tone: "ok" | "amber" | "red";
}

const DAY_MS = 86_400_000;

export function lanExpiryRemainingDays(
  lastConnectedAt: string | null | undefined,
  lanExpiryDays = 30,
  now = new Date(),
): number | null {
  const windowDays = Number.isFinite(lanExpiryDays) && lanExpiryDays > 0 ? lanExpiryDays : 30;
  if (!lastConnectedAt) return windowDays;
  const seen = Date.parse(lastConnectedAt);
  if (!Number.isFinite(seen)) return null;
  const remaining = seen + windowDays * DAY_MS - now.getTime();
  if (remaining <= 0) return 0;
  return Math.ceil(remaining / DAY_MS);
}

export function lanExpiryBadge(host: LanExpiryHost, now = new Date()): LanExpiryBadgeInfo | null {
  if (host.connectionMode !== "lan") return null;
  const days = lanExpiryRemainingDays(host.lastConnectedAt, host.lanExpiryDays ?? 30, now);
  if (days == null) return null;
  if (days <= 0) return { label: "LAN · Expired", tone: "red" };
  return { label: `LAN · Expires in ${days}d`, tone: days <= 5 ? "amber" : "ok" };
}
