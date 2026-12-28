import { useState } from "react";
import { api, archiveRawUrl } from "../../api";
import { screenshotCacheUrl } from "../../monitorLayout";
import { DesktopPage } from "../../pages/DesktopPage";
import type { CachedCapture, FriendHost, JobRecord, MonitorLayout } from "../../types";
import { Lightbox } from "../Lightbox";
import { ProgressBanner } from "../ProgressBanner";
import { useRelay } from "../RelayContext";
import { MobileTrackpadDeck } from "./MobileTrackpadDeck";

export function MobileDesktopTab({ host, active }: { host: FriendHost; active: boolean }) {
  const { relayEnabled } = useRelay();
  const [shotOpen, setShotOpen] = useState(false);
  const [shots, setShots] = useState<string[]>([]);
  const [shotStatus, setShotStatus] = useState("");
  const [shotStarted, setShotStarted] = useState<string | null>(null);
  const [shotRunning, setShotRunning] = useState(false);
  const [shotMeta, setShotMeta] = useState<MonitorLayout[]>([]);
  const [compareCache, setCompareCache] = useState<{ latest: CachedCapture | null; previous: CachedCapture | null } | null>(null);
  const [lightbox, setLightbox] = useState<string | null>(null);

  const startShots = async () => {
    setShotOpen(true);
    setShots([]);
    setShotMeta([]);
    setShotRunning(true);
    setShotStarted(new Date().toISOString());
    setShotStatus("Capturing displays...");
    try {
      const data = await api<{ job: JobRecord }>(`/api/hosts/${host.id}/screenshot`, {
        method: "POST",
        body: JSON.stringify({ relay: relayEnabled, jpeg: relayEnabled }),
      });
      const poll = async () => {
        const current = await api<{ job: JobRecord }>(`/api/jobs/${data.job.id}`);
        const last = current.job.lines.at(-1);
        if (last) setShotStatus(last.replace(/^\[[^\]]+\]\s*/, ""));
        if (current.job.state === "running") {
          window.setTimeout(() => void poll(), 800);
          return;
        }
        setShotRunning(false);
        if (current.job.state === "failed") {
          setShotStatus(current.job.error || "Screenshot failed");
          return;
        }
        setShots(current.job.screenshots);
        setShotMeta((current.job.result?.monitors as MonitorLayout[] | undefined) ?? []);
        setShotStatus(`Captured ${current.job.screenshots.length} monitor(s)`);
      };
      void poll();
    } catch (err) {
      setShotRunning(false);
      setShotStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const openCompare = () => {
    void api<{ latest: CachedCapture | null; previous: CachedCapture | null }>(`/api/hosts/${host.id}/screenshots/cache`).then((data) => {
      setCompareCache(data);
    });
  };

  return (
    <div className={`mobile-desktop-tab ${active ? "" : "hidden"}`} aria-hidden={!active}>
      <div className="mb-3 grid grid-cols-2 gap-2">
        <button className="btn btn-accent" onClick={() => void startShots()} disabled={shotRunning}>
          Grab Screenshot
        </button>
        <button className="btn" onClick={openCompare}>
          Last Capture / Compare
        </button>
      </div>
      <div className="mobile-desktop-embed">
        <DesktopPage persist />
      </div>
      <MobileTrackpadDeck active={active} />

      {shotOpen ? (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-3 sm:items-center">
          <div className="panel max-h-[85vh] w-full overflow-auto p-3">
            <div className="mb-3 flex items-start justify-between gap-2">
              <div>
                <h2 className="font-semibold">Screenshots · {host.name}</h2>
                <p className="text-sm text-[var(--muted)]">{shotStatus}</p>
              </div>
              <button className="btn text-xs" onClick={() => setShotOpen(false)}>
                Close
              </button>
            </div>
            <ProgressBanner active={shotRunning} label="Grabbing silent multi-monitor screenshots" startedAt={shotStarted} detail={shotStatus} />
            <div className="grid gap-3">
              {shots.map((rel) => {
                const file = rel.split("/").pop() ?? rel;
                const meta = shotMeta.find((item) => item.file === file);
                return (
                  <button key={rel} className="overflow-hidden rounded-lg border border-[var(--line)] text-left" onClick={() => setLightbox(archiveRawUrl(rel))}>
                    <img src={archiveRawUrl(rel)} alt={rel} className="w-full" />
                    <div className="flex flex-wrap gap-1 p-2 text-[11px]">
                      {meta ? <span className="badge">{meta.position}</span> : <span className="badge">{file}</span>}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {compareCache ? (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-3 sm:items-center">
          <div className="panel max-h-[85vh] w-full overflow-auto p-3">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold">Compare · {host.name}</h2>
              <button className="btn text-xs" onClick={() => setCompareCache(null)}>
                Close
              </button>
            </div>
            <div className="grid gap-4">
              {(["previous", "latest"] as const).map((slot) => {
                const capture = compareCache[slot];
                return (
                  <div key={slot}>
                    <div className="mb-2 text-sm font-medium">{slot === "previous" ? "Previous capture" : "Latest capture"}</div>
                    {!capture ? <div className="text-sm text-[var(--muted)]">No {slot} capture cached yet.</div> : null}
                    <div className="grid gap-2">
                      {capture?.files.map((file) => (
                        <img
                          key={file}
                          src={screenshotCacheUrl(host.id, slot, file, capture.capturedAt)}
                          alt={`${slot} ${file}`}
                          className="w-full rounded border border-[var(--line)]"
                        />
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {lightbox ? <Lightbox src={lightbox} onClose={() => setLightbox(null)} /> : null}
    </div>
  );
}
