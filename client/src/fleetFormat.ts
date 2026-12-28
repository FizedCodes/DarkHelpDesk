import type { FriendHost, HostStatus } from "./types";

export function formatExactTimestamp(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

export function formatCompactDuration(fromIso: string | null | undefined, now = Date.now()): string {
  if (!fromIso) return "";
  const started = new Date(fromIso).getTime();
  if (!Number.isFinite(started)) return "";
  const elapsed = Math.max(0, now - started);
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return "< 1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatLockPill(
  locked: boolean | null | undefined,
  changedAt: string | null | undefined,
  now = Date.now(),
): { label: string; title: string } | null {
  if (locked !== true && locked !== false) return null;
  const state = locked ? "Locked" : "Unlocked";
  const duration = formatCompactDuration(changedAt, now);
  const exact = changedAt ? new Date(changedAt) : null;
  const clock = exact && !Number.isNaN(exact.getTime()) ? exact.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  return {
    label: duration ? `${state} · ${duration}` : state,
    title: clock ? `${state} since ${clock}` : state,
  };
}

export function formatLastSeen(
  host: Pick<FriendHost, "status">,
  status: HostStatus | undefined = host.status,
  now = Date.now(),
): { text: string; title: string } {
  void now;
  if (status?.online) {
    return { text: "Just now", title: formatExactTimestamp(status.lastSeen) };
  }
  if (!status?.lastSeen) return { text: "Never", title: "" };
  return { text: formatExactTimestamp(status.lastSeen) || "Never", title: formatExactTimestamp(status.lastSeen) };
}

export function formatLastCheck(checkedAt: string | null | undefined, now = Date.now()): { text: string; title: string } {
  const title = formatExactTimestamp(checkedAt);
  if (!checkedAt) return { text: "Never", title: "" };
  const at = new Date(checkedAt).getTime();
  if (Number.isFinite(at) && now - at >= 0 && now - at < 60_000) {
    return { text: "Just now", title };
  }
  return { text: title || "Never", title };
}
