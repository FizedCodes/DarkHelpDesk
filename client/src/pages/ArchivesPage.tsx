import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, archiveRawUrl } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { useHosts } from "../components/HostContext";
import { Lightbox } from "../components/Lightbox";
import { ProgressBanner } from "../components/ProgressBanner";
import { useRelay } from "../components/RelayContext";
import { screenshotCacheUrl } from "../monitorLayout";
import type { ArchiveFriend, CachedCapture, CaptureMetadata, JobRecord, MonitorLayout } from "../types";

function formatBytes(bytes: number | undefined): string {
  const value = bytes ?? 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function sessionDate(session: ArchiveFriend["sessions"][number]): string {
  return session.date ?? session.id.slice(0, 10) ?? "Unknown date";
}

export function ArchivesPage() {
  const { confirm } = useConfirm();
  const { selected: selectedHost } = useHosts();
  const { relayEnabled } = useRelay();
  const [params] = useSearchParams();
  const folderFilter = params.get("pc") ?? params.get("friend") ?? "";
  const [pcs, setPcs] = useState<ArchiveFriend[]>([]);
  const [logRoot, setLogRoot] = useState("");
  const [usedBytes, setUsedBytes] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [sessionView, setSessionView] = useState<{ folder: string; id: string; files: string[]; metadata: CaptureMetadata | null } | null>(null);
  const [text, setText] = useState("");
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [openPc, setOpenPc] = useState<Record<string, boolean>>({});
  const [openDate, setOpenDate] = useState<Record<string, boolean>>({});
  const [openSession, setOpenSession] = useState<Record<string, boolean>>({});
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keepLatest, setKeepLatest] = useState(5);
  const [shotOpen, setShotOpen] = useState(false);
  const [shots, setShots] = useState<string[]>([]);
  const [shotStatus, setShotStatus] = useState("");
  const [shotStarted, setShotStarted] = useState<string | null>(null);
  const [shotRunning, setShotRunning] = useState(false);
  const [shotMeta, setShotMeta] = useState<MonitorLayout[]>([]);
  const [compareCache, setCompareCache] = useState<{ latest: CachedCapture | null; previous: CachedCapture | null } | null>(null);

  const load = async () => {
    const data = await api<{ friends: ArchiveFriend[]; logRoot: string; usedBytes: number }>("/api/archives");
    setPcs(data.friends);
    setLogRoot(data.logRoot);
    setUsedBytes(data.usedBytes ?? 0);
  };

  useEffect(() => {
    void load();
  }, []);

  const visible = useMemo(
    () => (folderFilter ? pcs.filter((pc) => pc.folder === folderFilter) : pcs),
    [pcs, folderFilter],
  );

  const selectedPaths = useMemo(() => Object.entries(checked).filter(([, on]) => on).map(([path]) => path), [checked]);

  const openFile = async (rel: string) => {
    setSessionView(null);
    setSelected(rel);
    if (/\.(png|jpg|jpeg|webp|gif)$/i.test(rel)) {
      setText("");
      return;
    }
    const data = await api<{ text: string }>(`/api/archives/file?path=${encodeURIComponent(rel)}`);
    setText(data.text);
  };

  const openCapture = async (folder: string, session: ArchiveFriend["sessions"][number]) => {
    setSelected(null);
    setText("");
    const shots = session.screenshots ?? session.files.filter((file) => /^mon-\d+\.(png|jpg|jpeg)$/i.test(file));
    let metadata: CaptureMetadata | null = null;
    if (session.files.includes("monitors.json")) {
      const data = await api<{ metadata: CaptureMetadata | null }>(
        `/api/archives/session?folder=${encodeURIComponent(folder)}&session=${encodeURIComponent(session.id)}`,
      );
      metadata = data.metadata;
    }
    setSessionView({ folder, id: session.id, files: shots, metadata });
  };

  const afterDelete = async (reclaimedBytes: number) => {
    setChecked({});
    setSelected(null);
    setSessionView(null);
    setText("");
    setNotice(`Deleted archives and reclaimed ${formatBytes(reclaimedBytes)}.`);
    await load();
  };

  const deleteSelected = async () => {
    if (selectedPaths.length === 0) return;
    const ok = await confirm({
      title: "Delete selected captures?",
      message: "This permanently removes the selected archive folders or files from Lab storage.",
      target: selectedPaths.join("\n"),
      confirmLabel: "Delete selected",
    });
    if (!ok) return;
    try {
      const result = await api<{ reclaimedBytes: number }>("/api/archives/delete", {
        method: "POST",
        body: JSON.stringify({ paths: selectedPaths }),
      });
      await afterDelete(result.reclaimedBytes);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const deleteOld = async (olderThanDays?: number, keep?: number, folder?: string) => {
    const label = keep != null ? `keeping only the latest ${keep}` : `older than ${olderThanDays} days`;
    const ok = await confirm({
      title: "Delete old captures?",
      message: `This permanently removes captures ${label}${folder ? ` for ${folder}` : ""}.`,
      confirmLabel: "Delete old captures",
    });
    if (!ok) return;
    try {
      const result = await api<{ reclaimedBytes: number }>("/api/archives/delete-old", {
        method: "POST",
        body: JSON.stringify({ folder, olderThanDays, keepLatest: keep }),
      });
      await afterDelete(result.reclaimedBytes);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const deleteAll = async (folder?: string) => {
    const ok = await confirm({
      title: folder ? `Delete all captures for ${folder}?` : "Delete all captures?",
      message: "This permanently removes archived scan and screenshot sessions. Live logs stay in place.",
      confirmLabel: "Delete all",
    });
    if (!ok) return;
    try {
      const result = await api<{ reclaimedBytes: number }>("/api/archives/delete-all", {
        method: "POST",
        body: JSON.stringify({ folder }),
      });
      await afterDelete(result.reclaimedBytes);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const toggle = (path: string) => setChecked((prev) => ({ ...prev, [path]: !prev[path] }));

  const startShots = async () => {
    if (!selectedHost) return;
    setShotOpen(true);
    setShots([]);
    setShotMeta([]);
    setShotRunning(true);
    setShotStarted(new Date().toISOString());
    setShotStatus("Capturing displays...");
    try {
      const data = await api<{ job: JobRecord }>(`/api/hosts/${selectedHost.id}/screenshot`, {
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
        await load();
      };
      void poll();
    } catch (err) {
      setShotRunning(false);
      setShotStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const openCompare = () => {
    if (!selectedHost) return;
    void api<{ latest: CachedCapture | null; previous: CachedCapture | null }>(`/api/hosts/${selectedHost.id}/screenshots/cache`).then((data) => {
      setCompareCache(data);
    });
  };

  return (
    <div>
      {selectedHost ? (
        <div className="panel mb-4 grid grid-cols-2 gap-2 p-3 md:hidden">
          <button className="btn btn-accent" onClick={() => void startShots()} disabled={shotRunning}>
            Grab Screenshot
          </button>
          <button className="btn" onClick={openCompare}>
            Last Capture / Compare
          </button>
        </div>
      ) : null}
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Archive Browser</h1>
          <p className="text-sm text-[var(--muted)] mono">{logRoot}</p>
        </div>
        <div className="badge">Storage used: {formatBytes(usedBytes)}</div>
      </div>
      {notice ? <p className="mb-3 text-sm text-[var(--ok)]">{notice}</p> : null}
      {error ? <p className="mb-3 text-sm text-[var(--danger)]">{error}</p> : null}
      <div className="panel mb-4 flex flex-wrap items-center gap-2 p-3">
        <button className="btn btn-danger" disabled={selectedPaths.length === 0} onClick={() => void deleteSelected()}>
          Delete selected
        </button>
        <button className="btn" onClick={() => void deleteOld(7)}>
          Clear older than 7 days
        </button>
        <button className="btn" onClick={() => void deleteOld(30)}>
          Clear older than 30 days
        </button>
        <label className="flex items-center gap-2 text-sm">
          Keep latest
          <input className="input w-16" type="number" min={0} value={keepLatest} onChange={(e) => setKeepLatest(Number(e.target.value))} />
        </label>
        <button className="btn" onClick={() => void deleteOld(undefined, keepLatest)}>
          Clear extras
        </button>
        <button className="btn btn-danger" onClick={() => void deleteAll()}>
          Clear all
        </button>
      </div>
      <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
        <div className="panel max-h-[75vh] overflow-auto p-3">
          {visible.length === 0 ? <div className="text-sm text-[var(--muted)]">No archived sessions yet.</div> : null}
          {visible.map((pc) => {
            const pcOpen = openPc[pc.folder] ?? true;
            const dates = [...new Set(pc.sessions.map(sessionDate))];
            return (
              <div key={pc.folder} className="mb-3 rounded-lg border border-[var(--line)]">
                <div className="flex items-center gap-2 px-2 py-2">
                  <input type="checkbox" checked={Boolean(checked[pc.folder])} onChange={() => toggle(pc.folder)} />
                  <button className="flex min-w-0 flex-1 items-center justify-between text-left" onClick={() => setOpenPc((prev) => ({ ...prev, [pc.folder]: !pcOpen }))}>
                    <span className="truncate text-sm font-semibold">{pc.folder}</span>
                    <span className="text-xs text-[var(--muted)]">
                      {pc.sessions.length} · {formatBytes(pc.sizeBytes)} · {pcOpen ? "Hide" : "Show"}
                    </span>
                  </button>
                </div>
                {pcOpen
                  ? dates.map((date) => {
                      const dateKey = `${pc.folder}/${date}`;
                      const dateOpen = openDate[dateKey] ?? true;
                      const sessions = pc.sessions.filter((session) => sessionDate(session) === date);
                      return (
                        <div key={dateKey} className="border-t border-[var(--line)] px-2 py-2">
                          <button className="mb-1 flex w-full items-center justify-between text-left text-xs text-[var(--muted)]" onClick={() => setOpenDate((prev) => ({ ...prev, [dateKey]: !dateOpen }))}>
                            <span>{date}</span>
                            <span>
                              {sessions.length} capture{sessions.length === 1 ? "" : "s"} · {dateOpen ? "Minimize" : "Expand"}
                            </span>
                          </button>
                          {dateOpen
                            ? sessions.map((session) => {
                                const sessionPath = `${pc.folder}/${session.id}`;
                                const sessionOpen = openSession[sessionPath] ?? false;
                                const empty = session.empty || session.files.length === 0;
                                const failed = session.failed && (session.screenshots?.length ?? 0) === 0 && !session.files.some((file) => file.endsWith(".log"));
                                return (
                                  <div key={session.id} className={`mb-2 ml-1 ${empty || failed ? "opacity-60" : ""}`}>
                                    <div className="flex items-center gap-2">
                                      <input type="checkbox" checked={Boolean(checked[sessionPath])} onChange={() => toggle(sessionPath)} />
                                      <button className="mono min-w-0 flex-1 truncate text-left text-xs text-[var(--accent)]" onClick={() => void openCapture(pc.folder, session)}>
                                        {session.id}
                                        {empty ? " · empty" : failed ? " · failed capture" : session.screenshots && session.screenshots.length > 1 ? ` · ${session.screenshots.length} monitors` : ""}
                                      </button>
                                      <button className="text-[11px] text-[var(--muted)]" onClick={() => setOpenSession((prev) => ({ ...prev, [sessionPath]: !sessionOpen }))}>
                                        {sessionOpen ? "Hide files" : "Files"}
                                      </button>
                                    </div>
                                    {sessionOpen
                                      ? session.files.map((file) => {
                                          const rel = `${sessionPath}/${file}`;
                                          return (
                                            <button key={rel} className="block w-full truncate rounded px-2 py-1 text-left text-sm hover:bg-[#1b212c]" onClick={() => void openFile(rel)}>
                                              {file}
                                            </button>
                                          );
                                        })
                                      : null}
                                  </div>
                                );
                              })
                            : null}
                        </div>
                      );
                    })
                  : null}
                <div className="border-t border-[var(--line)] px-2 py-2">
                  <button className="btn btn-danger w-full" onClick={() => void deleteAll(pc.folder)}>
                    Clear this PC
                  </button>
                </div>
              </div>
            );
          })}
        </div>
        <div className="panel min-h-[50vh] p-4">
          {!selected && !sessionView ? <div className="text-[var(--muted)]">Select a capture timestamp to view every monitor together.</div> : null}
          {sessionView ? (
            <div>
              <div className="mb-3 text-sm text-[var(--muted)]">
                {sessionView.folder} · {sessionView.id}
              </div>
              {sessionView.files.length === 0 ? (
                <div className="text-sm text-[var(--warn)]">This capture directory is empty or the screenshot job failed.</div>
              ) : (
                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                  {(sessionView.metadata?.monitors ?? sessionView.files.map((file, index) => ({ file, name: file, position: "Center", primary: index === 0, width: 0, height: 0 }))).map((monitor) => {
                    const rel = `${sessionView.folder}/${sessionView.id}/${monitor.file}`;
                    return (
                      <button key={rel} className="overflow-hidden rounded-lg border border-[var(--line)] text-left" onClick={() => setLightbox(archiveRawUrl(rel))}>
                        <img src={archiveRawUrl(rel)} alt={rel} className="w-full" />
                        <div className="flex flex-wrap gap-1 p-2 text-[11px]">
                          <span className="badge">{monitor.position}</span>
                          {monitor.primary ? <span className="badge">Primary</span> : null}
                          {monitor.width ? (
                            <span className="badge">
                              {monitor.width}×{monitor.height}
                            </span>
                          ) : null}
                          <span className="badge">{monitor.name}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}
          {selected && /\.(png|jpg|jpeg|webp|gif)$/i.test(selected) ? (
            <button onClick={() => setLightbox(archiveRawUrl(selected))}>
              <img src={archiveRawUrl(selected)} alt={selected} className="max-h-[70vh] rounded-lg border border-[var(--line)]" />
            </button>
          ) : null}
          {selected && text ? <pre className="log-view max-h-[70vh] p-3">{text}</pre> : null}
        </div>
      </div>
      {shotOpen ? (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-3 md:hidden">
          <div className="panel max-h-[85vh] w-full overflow-auto p-3">
            <div className="mb-3 flex items-start justify-between gap-2">
              <div>
                <h2 className="font-semibold">Screenshots · {selectedHost?.name ?? "PC"}</h2>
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

      {compareCache && selectedHost ? (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-3 md:hidden">
          <div className="panel max-h-[85vh] w-full overflow-auto p-3">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold">Compare · {selectedHost.name}</h2>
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
                          src={screenshotCacheUrl(selectedHost.id, slot, file, capture.capturedAt)}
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
