import { useEffect, useRef } from "react";
import { LOG_TONE_CLASS, parseLogLine } from "../logColor";

export function LogView({ lines, className = "" }: { lines: string[]; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);
  return (
    <div ref={ref} className={`log-view p-3 ${className}`}>
      {lines.length === 0 ? <div className="text-[var(--muted)]">No log lines yet.</div> : null}
      {lines.map((line, index) => {
        const parsed = parseLogLine(line);
        return (
          <div key={`${index}-${line.slice(0, 24)}`} className="log-line">
            {parsed.spans.map((span, spanIndex) => (
              <span key={spanIndex} className={LOG_TONE_CLASS[span.tone]}>
                {span.text}
              </span>
            ))}
          </div>
        );
      })}
    </div>
  );
}
