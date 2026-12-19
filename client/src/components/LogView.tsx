import { useEffect, useRef } from "react";

export function LogView({ lines, className = "" }: { lines: string[]; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);
  return (
    <div ref={ref} className={`log-view p-3 ${className}`}>
      {lines.length === 0 ? <div className="text-[var(--muted)]">No log lines yet.</div> : lines.join("\n")}
    </div>
  );
}
