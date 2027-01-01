import { lanExpiryBadge } from "../lanExpiry";
import type { FriendHost } from "../types";

export function LanExpiryBadge({ host, now }: { host: FriendHost; now?: Date }) {
  const badge = lanExpiryBadge(host, now);
  if (!badge) return null;
  const tone = badge.tone === "red" ? "badge-expired" : badge.tone === "amber" ? "badge-warn" : "";
  return <span className={`badge ${tone}`.trim()}>{badge.label}</span>;
}
