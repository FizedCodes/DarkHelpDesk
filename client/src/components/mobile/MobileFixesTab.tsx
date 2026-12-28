import { useEffect, useRef, useState } from "react";
import { api, openEventSource } from "../../api";
import type { ActionPreset, FriendHost, JobRecord } from "../../types";
import { useConfirm } from "../ConfirmDialog";
import { FIXES_STAGES, StageLoader } from "../StageLoader";
import { useSilent } from "../SilentContext";
import { MobileOutputBox } from "./MobileOutputBox";

export function MobileFixesTab({ host }: { host: FriendHost }) {
  const { confirm } = useConfirm();
  const { silentMode } = useSilent();
  const [presets, setPresets] = useState<ActionPreset[]>([]);
  const [presetId, setPresetId] = useState("");
  const [script, setScript] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState("Live output");
  const [lines, setLines] = useState<string[]>([]);
  const [jobState, setJobState] = useState<"running" | "succeeded" | "failed" | null>(null);
  const sourceRef = useRef<EventSource | null>(null);

  useEffect(() => {
    void api<{ presets: ActionPreset[] }>("/api/actions/presets").then((data) => setPresets(data.presets));
    return () => sourceRef.current?.close();
  }, []);

  const attachJob = (job: JobRecord, nextTitle: string) => {
    sourceRef.current?.close();
    setTitle(nextTitle);
    setLines([]);
    setJobState("running");
    const source = openEventSource(
      `/api/jobs/${job.id}/stream`,
      (line) => setLines((prev) => [...prev.slice(-1999), line]),
      (next) => {
        const record = next as JobRecord;
        if (record.state !== "running") {
          setJobState(record.state);
          source.close();
        }
      },
    );
    sourceRef.current = source;
  };

  const startScan = async () => {
    setBusy(true);
    setError(null);
    try {
      const data = await api<{ job: JobRecord }>(`/api/hosts/${host.id}/scan`, { method: "POST" });
      attachJob(data.job, `Silent Scan · ${host.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (nextPresetId = presetId, nextScript = script) => {
    const nextTitle = presets.find((preset) => preset.id === nextPresetId)?.name ?? "Custom PowerShell";
    const ok = await confirm({
      title: silentMode ? "Run Silent Fix?" : "Run Visible Fix?",
      message: silentMode
        ? "This runs invisibly in the background over SSH with zero popups and can change system settings."
        : "This opens a visible PowerShell window on the remote desktop and can change system settings.",
      target: `${host.name} · ${host.hostname} · ${nextTitle}`,
      confirmLabel: silentMode ? "Run Silent Fix" : "Run Visible Fix",
    });
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      const body = nextPresetId ? { presetId: nextPresetId } : { script: nextScript };
      const data = await api<{ job: JobRecord }>(`/api/hosts/${host.id}/action`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      attachJob(data.job, nextTitle);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="grid grid-cols-2 gap-2">
        <button className="btn btn-accent mobile-hero-btn" disabled={busy} onClick={() => void startScan()}>
          Silent Scan
        </button>
        <button
          className="btn btn-fix mobile-hero-btn"
          disabled={busy}
          onClick={() => {
            if (presetId || script.trim()) void runAction();
            else document.getElementById("mobile-fix-presets")?.scrollIntoView({ behavior: "smooth", block: "start" });
          }}
        >
          {silentMode ? "Silent Fix" : "Visible Fix"}
        </button>
      </div>

      <div className="mt-3">
        <StageLoader active={busy || jobState === "running"} stages={FIXES_STAGES} />
      </div>

      {jobState ? (
        <MobileOutputBox
          title={title}
          lines={lines}
          state={jobState}
          onClear={() => {
            sourceRef.current?.close();
            setLines([]);
            setJobState(null);
          }}
        />
      ) : null}

      <div id="mobile-fix-presets" className="mt-4 space-y-2">
        {presets.map((preset) => (
          <button
            key={preset.id}
            className={`panel w-full p-3 text-left ${presetId === preset.id ? "ring-2 ring-[var(--accent)]" : ""}`}
            onClick={() => {
              setPresetId(preset.id);
              setScript("");
            }}
          >
            <span className="block font-medium">{preset.name}</span>
            <span className="text-sm text-[var(--muted)]">{preset.description}</span>
          </button>
        ))}
      </div>

      <label className="mt-4 block text-sm">
        Custom PowerShell
        <textarea
          className="input mono mt-1 min-h-24"
          value={script}
          onChange={(event) => {
            setScript(event.target.value);
            setPresetId("");
          }}
          placeholder="Get-Service Audiosrv"
        />
      </label>
      {error ? <p className="mt-3 text-sm text-[var(--danger)]">{error}</p> : null}
      <button
        className="btn btn-accent mt-3 w-full"
        disabled={busy || (!presetId && !script.trim())}
        onClick={() => void runAction()}
      >
        {busy ? "Starting..." : silentMode ? "Run Silent Action" : "Run Visible Action"}
      </button>
    </div>
  );
}
