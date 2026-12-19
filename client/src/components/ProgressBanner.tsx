import { useEffect, useState } from "react";

export function useElapsed(active: boolean, startedAt?: string | number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [active]);
  if (!active) return 0;
  const start = typeof startedAt === "string" ? Date.parse(startedAt) : startedAt ?? now;
  return Math.max(0, now - (Number.isFinite(start) ? start : now));
}

export function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes}m ${seconds.toString().padStart(2, "0")}s` : `${seconds}s`;
}

export function ProgressBanner({
  active,
  label,
  percent,
  startedAt,
  detail,
}: {
  active: boolean;
  label: string;
  percent?: number | null;
  startedAt?: string | number | null;
  detail?: string | null;
}) {
  const elapsed = useElapsed(active, startedAt);
  if (!active) return null;
  const width = percent == null ? 35 : Math.max(4, Math.min(100, percent));
  return (
    <div className="panel mb-3 p-3" role="status" aria-live="polite">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <div className="flex items-center gap-2">
          <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-[var(--accent)] border-t-transparent" />
          <span>{label}</span>
        </div>
        <div className="text-xs text-[var(--muted)]">
          {percent != null ? `${Math.round(percent)}% · ` : ""}
          {formatElapsed(elapsed)}
        </div>
      </div>
      {detail ? <div className="mt-1 text-xs text-[var(--muted)]">{detail}</div> : null}
      <div className="mt-2 h-2 overflow-hidden rounded bg-[#0f131a]">
        <div
          className={`h-2 rounded bg-[var(--accent)] ${percent == null ? "progress-indeterminate" : ""}`}
          style={{ width: `${width}%` }}
        />
      </div>
    </div>
  );
}
