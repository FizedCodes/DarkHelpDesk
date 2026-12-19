import { useEffect, useState } from "react";
import { api } from "../api";
import type { ActionPreset, FriendHost, JobRecord } from "../types";
import { useConfirm } from "./ConfirmDialog";
import { LogView } from "./LogView";
import { ProgressBanner } from "./ProgressBanner";

export function ActionDrawer({ host, onClose }: { host: FriendHost; onClose: () => void }) {
  const [presets, setPresets] = useState<ActionPreset[]>([]);
  const [presetId, setPresetId] = useState("");
  const [script, setScript] = useState("");
  const [job, setJob] = useState<JobRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { confirm } = useConfirm();

  useEffect(() => {
    void api<{ presets: ActionPreset[] }>("/api/actions/presets").then((data) => setPresets(data.presets));
  }, []);

  useEffect(() => {
    if (!job || job.state !== "running") return;
    const timer = setInterval(() => {
      void api<{ job: JobRecord }>(`/api/jobs/${job.id}`).then((data) => setJob(data.job));
    }, 1000);
    return () => clearInterval(timer);
  }, [job]);

  const run = async () => {
    const title = presets.find((preset) => preset.id === presetId)?.name ?? "Custom PowerShell";
    const ok = await confirm({
      title: "Run Visible Fix?",
      message: "This opens a visible PowerShell window on the friend's desktop and can change system settings.",
      target: `${host.name} · ${host.hostname} · ${title}`,
      confirmLabel: "Run Visible Fix",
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
      setJob(data.job);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/50">
      <div className="h-full w-full max-w-xl overflow-auto border-l border-[var(--line)] bg-[#10141b] p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-xs uppercase tracking-[0.18em] text-[var(--warn)]">Visible action</div>
            <h2 className="text-lg font-semibold">
              {host.name} · {host.hostname}
            </h2>
            <p className="mt-1 text-sm text-[var(--muted)]">
              This opens a visible PowerShell window on the friend&apos;s desktop, prints each step, then closes after 10 seconds.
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
          {busy ? "Starting..." : "Run Visible Action"}
        </button>
        {job ? (
          <div className="mt-4">
            <ProgressBanner active={job.state === "running"} label="Visible Fix running on the friend PC" startedAt={job.startedAt} detail={job.lines.at(-1)} />
            <div className="mb-2 text-sm text-[var(--muted)]">
              Job {job.state}
              {job.error ? ` — ${job.error}` : ""}
            </div>
            <LogView lines={job.lines} className="h-56" />
          </div>
        ) : null}
      </div>
    </div>
  );
}
