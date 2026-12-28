import { useEffect, useRef, useState } from "react";
import { api, openEventSource } from "../api";
import type { ActionPreset, FriendHost, JobRecord } from "../types";
import { ACTION_OUTPUT_DEFAULT_WIDTH, clampActionOutputWidth } from "../actionOutput";
import { useConfirm } from "./ConfirmDialog";
import { useSilent } from "./SilentContext";
import { LogView } from "./LogView";

function statusLabel(state: JobRecord["state"] | undefined): string {
  if (state === "succeeded") return "Succeeded";
  if (state === "failed") return "Failed";
  return "Running...";
}

export function ActionDrawer({ host, onClose }: { host: FriendHost; onClose: () => void }) {
  const [presets, setPresets] = useState<ActionPreset[]>([]);
  const [presetId, setPresetId] = useState("");
  const [script, setScript] = useState("");
  const [job, setJob] = useState<JobRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionTitle, setActionTitle] = useState("Repair action");
  const [outputOpen, setOutputOpen] = useState(false);
  const [outputWidth, setOutputWidth] = useState(ACTION_OUTPUT_DEFAULT_WIDTH);
  const [autoClose, setAutoClose] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [paused, setPaused] = useState(false);
  const [copied, setCopied] = useState(false);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const { confirm } = useConfirm();
  const { silentMode } = useSilent();

  useEffect(() => {
    void api<{ presets: ActionPreset[] }>("/api/actions/presets").then((data) => setPresets(data.presets));
  }, []);

  useEffect(() => {
    if (!job?.id) return;
    const source = openEventSource(
      `/api/jobs/${job.id}/stream`,
      (line) => {
        setJob((prev) => (prev && prev.id === job.id ? { ...prev, lines: [...prev.lines, line] } : prev));
      },
      (next) => {
        const incoming = next as JobRecord;
        setJob((prev) => (prev && prev.id === incoming.id ? { ...prev, ...incoming, lines: prev.lines } : prev));
        if (incoming.state !== "running") source.close();
      },
    );
    return () => source.close();
  }, [job?.id]);

  useEffect(() => {
    if (!autoClose || paused || !job || job.state === "running") {
      if (!autoClose || !job || job.state === "running") setCountdown(null);
      return;
    }
    setCountdown(10);
    const timer = window.setInterval(() => {
      setCountdown((prev) => {
        if (prev == null) return prev;
        if (prev <= 1) {
          window.clearInterval(timer);
          setOutputOpen(false);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [autoClose, paused, job?.id, job?.state]);

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      if (!dragRef.current) return;
      const delta = dragRef.current.startX - event.clientX;
      setOutputWidth(clampActionOutputWidth(dragRef.current.startWidth + delta));
    };
    const onUp = () => {
      dragRef.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, []);

  const run = async () => {
    const title = presets.find((preset) => preset.id === presetId)?.name ?? "Custom PowerShell";
    const ok = await confirm({
      title: silentMode ? "Run Silent Fix?" : "Run Visible Fix?",
      message: silentMode
        ? "This runs invisibly in the background over SSH with zero popups and can change system settings."
        : "This opens a visible PowerShell window on the remote desktop and can change system settings.",
      target: `${host.name} · ${host.hostname} · ${title}`,
      confirmLabel: silentMode ? "Run Silent Fix" : "Run Visible Fix",
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      const body = presetId ? { presetId } : { script };
      const data = await api<{ job: JobRecord }>(`/api/hosts/${host.id}/action`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      setActionTitle(title);
      setJob({ ...data.job, lines: [] });
      setOutputOpen(true);
      setAutoClose(false);
      setPaused(false);
      setCountdown(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const copyOutput = async () => {
    const text = (job?.lines ?? []).join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const showOutput = outputOpen && job;

  return (
    <div className="fixed inset-0 z-50 bg-black/50">
      <div className="action-drawer-shell">
        {showOutput ? (
          <aside className="action-output-panel" style={{ width: outputWidth }} aria-label="Live action output">
            <button
              type="button"
              className="action-output-resize"
              aria-label="Resize live output panel"
              onPointerDown={(event) => {
                event.preventDefault();
                dragRef.current = { startX: event.clientX, startWidth: outputWidth };
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
            />
            <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[var(--line)] px-4 py-3">
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold">{actionTitle}</div>
                <div className="truncate text-xs text-[var(--muted)]">
                  {host.name} · {host.hostname}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`badge ${job.state === "succeeded" ? "badge-online" : job.state === "failed" ? "badge-offline" : ""}`}
                >
                  {statusLabel(job.state)}
                </span>
                <button
                  className={`btn text-xs ${autoClose ? "btn-accent" : ""}`}
                  onClick={() => {
                    setAutoClose((prev) => !prev);
                    setCountdown(null);
                    setPaused(false);
                  }}
                >
                  {autoClose ? "Auto-close (10s)" : "Keep open"}
                </button>
                {countdown != null && countdown > 0 ? (
                  <button
                    className="btn text-xs"
                    onClick={() => {
                      setPaused(true);
                      setCountdown(null);
                    }}
                  >
                    Pause · Auto-close in {countdown}s
                  </button>
                ) : null}
                <button className="btn text-xs" onClick={() => void copyOutput()}>
                  {copied ? "Copied" : "Copy"}
                </button>
                <button className="btn text-xs" onClick={() => setOutputOpen(false)}>
                  Close
                </button>
              </div>
            </div>
            <LogView lines={job.lines} className="min-h-0 flex-1 rounded-none border-0" />
          </aside>
        ) : null}
        <div className="h-full w-full max-w-xl overflow-auto border-l border-[var(--line)] bg-[#10141b] p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-xs uppercase tracking-[0.18em] text-[var(--warn)]">{silentMode ? "Silent action" : "Visible action"}</div>
              <h2 className="text-lg font-semibold">
                {host.name} · {host.hostname}
              </h2>
              <p className="mt-1 text-sm text-[var(--muted)]">
                {silentMode
                  ? "This runs invisibly in Session 0 over SSH, streams output into Live Logs, and never opens a desktop window."
                  : "This opens a visible PowerShell window on the remote desktop, prints each step, then closes after 10 seconds."}
              </p>
            </div>
            <button className="btn" onClick={onClose}>
              Close
            </button>
          </div>
          <div className="mt-4 space-y-2">
            {presets.map((preset) => (
              <label key={preset.id} className="panel flex cursor-pointer gap-3 p-3">
                <input
                  type="radio"
                  name="preset"
                  checked={presetId === preset.id}
                  onChange={() => {
                    setPresetId(preset.id);
                    setScript("");
                  }}
                />
                <span>
                  <span className="block font-medium">{preset.name}</span>
                  <span className="text-sm text-[var(--muted)]">{preset.description}</span>
                </span>
              </label>
            ))}
          </div>
          <label className="mt-4 block text-sm">
            Custom PowerShell
            <textarea
              className="input mono mt-1 min-h-32"
              value={script}
              onChange={(e) => {
                setScript(e.target.value);
                setPresetId("");
              }}
              placeholder="Get-Service Audiosrv"
            />
          </label>
          {error ? <p className="mt-3 text-sm text-[var(--danger)]">{error}</p> : null}
          <button className="btn btn-accent mt-4" disabled={busy || (!presetId && !script.trim())} onClick={() => void run()}>
            {busy ? "Starting..." : silentMode ? "Run Silent Action" : "Run Visible Action"}
          </button>
          {job && !outputOpen ? (
            <button className="btn mt-3" onClick={() => setOutputOpen(true)}>
              Show live output
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
