import type { SshRouteMode } from "../types";

const OPTIONS: Array<{ id: SshRouteMode; label: string }> = [
  { id: "auto", label: "Auto" },
  { id: "grokbot", label: "Grok Bot" },
  { id: "lab", label: "Lab" },
];

export function RouteSelector({
  value,
  onChange,
  compact = false,
}: {
  value: SshRouteMode;
  onChange: (value: SshRouteMode) => void;
  compact?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {compact ? null : <span className="text-xs uppercase tracking-[0.16em] text-[var(--muted)]">SSH Host</span>}
      <div className="inline-flex rounded-full border border-[var(--line)] bg-[#0f131a] p-1">
        {OPTIONS.map((option) => (
          <button
            key={option.id}
            type="button"
            className={`rounded-full px-3 py-1 text-xs ${value === option.id ? "bg-[#1b3a38] text-[#b8fff6]" : "text-[var(--muted)] hover:text-white"}`}
            onClick={() => onChange(option.id)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}
