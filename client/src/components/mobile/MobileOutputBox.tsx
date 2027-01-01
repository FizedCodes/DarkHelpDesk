import { useState } from "react";
import { jobStatusLabel } from "../../mobileShell";
import { LogView } from "../LogView";

export function MobileOutputBox({
  title,
  lines,
  state,
  onClear,
}: {
  title: string;
  lines: string[];
  state: "running" | "succeeded" | "failed";
  onClear: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const label = jobStatusLabel(state);

  const copyOutput = async () => {
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="panel mt-3 flex min-h-[12rem] flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] px-3 py-2">
        <div className="min-w-0 truncate text-sm font-semibold">{title}</div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`badge ${state === "succeeded" ? "badge-online" : state === "failed" ? "badge-offline" : ""}`}>{label}</span>
          <button className="btn text-xs" onClick={() => void copyOutput()}>
            {copied ? "Copied" : "Copy"}
          </button>
          <button className="btn text-xs" onClick={onClear}>
            Clear
          </button>
        </div>
      </div>
      <LogView lines={lines} className="min-h-[10rem] flex-1 rounded-none border-0" />
    </div>
  );
}
