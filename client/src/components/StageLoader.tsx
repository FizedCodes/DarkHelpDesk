import { useEffect, useState } from "react";

export const CONSOLE_STAGES = ["Opening SOCKS5 tunnel", "SSH handshake", "Authenticating", "Shell ready"] as const;
export const DESKTOP_STAGES = ["Starting streamer", "Opening tunnel", "Handshaking stream", "Stream live"] as const;
export const FIXES_STAGES = ["Connecting host", "Running diagnostics", "Collecting telemetry", "Building report"] as const;
export const FILES_STAGES = ["Connecting SFTP", "Listing directory", "Syncing metadata", "Ready"] as const;
export const PROCESSES_STAGES = ["Querying host", "Reading processes", "Measuring RAM/CPU", "Ready"] as const;
export const SCREENSHOT_STAGES = ["Signaling host", "Capturing frame", "Encoding PNG", "Saving archive"] as const;
export const LAN_SCAN_STAGES = ["Detecting local subnet", "Sweeping ARP & hosts", "Probing SSH port 22", "Matching fleet"] as const;
export const ONBOARD_STAGES = ["Connecting over SSH", "Reading installed software", "Preparing link choices", "Ready to link"] as const;

export function clampStage(stage: number, total: number): number {
  if (!Number.isFinite(stage)) return 1;
  return Math.max(1, Math.min(total, Math.round(stage)));
}

export function stageFromPercent(percent: number | null | undefined, total = 4): number {
  if (percent == null || !Number.isFinite(percent)) return 1;
  if (percent >= 100) return total;
  const ratio = Math.max(0, Math.min(99.9, percent)) / 100;
  return clampStage(Math.floor(ratio * total) + 1, total);
}

export function stagedPercent(stage: number, total: number, percent?: number | null): number {
  if (percent != null && Number.isFinite(percent)) return Math.max(6, Math.min(100, percent));
  return Math.max(8, Math.min(96, Math.round((clampStage(stage, total) / total) * 92)));
}

export function useTimedStage(active: boolean, total = 4, intervalMs = 420): number {
  const [stage, setStage] = useState(1);
  useEffect(() => {
    if (!active) {
      setStage(1);
      return;
    }
    setStage(1);
    const timer = window.setInterval(() => {
      setStage((prev) => Math.min(total - 1, prev + 1));
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [active, intervalMs, total]);
  return active ? stage : 1;
}

export function StageLoader({
  active,
  stages,
  stage,
  total,
  label,
  percent,
  detail,
  compact = false,
}: {
  active: boolean;
  stages: readonly string[];
  stage?: number | null;
  total?: number | null;
  label?: string | null;
  percent?: number | null;
  detail?: string | null;
  compact?: boolean;
}) {
  const count = total && total > 0 ? total : stages.length || 4;
  const timedStage = useTimedStage(active && stage == null && percent == null, count);
  if (!active) return null;
  const current = clampStage(stage ?? (percent != null ? stageFromPercent(percent, count) : timedStage), count);
  const currentLabel = label || stages[current - 1] || stages[0] || "Working";
  const width = stagedPercent(current, count, percent);
  return (
    <div className={`stage-loader panel ${compact ? "stage-loader-compact p-2" : "p-3"}`} role="status" aria-live="polite">
      <div className="mb-2 flex items-center justify-between gap-2 text-sm">
        <span>
          Stage {current}/{count}: {currentLabel}
        </span>
        <span className="text-xs text-[var(--muted)]">{Math.round(width)}%</span>
      </div>
      <div className="stage-loader-steps ssh-steps mb-2">
        {stages.map((step, index) => {
          const stepNumber = index + 1;
          const state = current > stepNumber ? "ssh-step-done" : current === stepNumber ? "ssh-step-active" : "";
          return (
            <div key={step} className={`ssh-step ${state}`.trim()}>
              {stepNumber}. {step}
            </div>
          );
        })}
      </div>
      {detail ? <div className="mb-2 text-xs text-[var(--muted)]">{detail}</div> : null}
      <div className="stage-loader-track h-2 overflow-hidden rounded bg-[#0f131a]">
        <div className="stage-loader-bar h-2 rounded" style={{ width: `${width}%` }} />
      </div>
    </div>
  );
}
