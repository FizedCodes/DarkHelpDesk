import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import { useConfirm } from "../components/ConfirmDialog";
import { useHostPicker } from "../components/HostPicker";
import { ProgressBanner } from "../components/ProgressBanner";
import { FILES_STAGES, StageLoader } from "../components/StageLoader";
import { clearRemoteVncCache, clearRemoteWebrtcCache } from "../remoteCache";

interface RemoteEntry {
  name: string;
  path: string;
  type: "dir" | "file" | "other";
  size: number;
  mtime: string | null;
}

interface SizeScan {
  id: string;
  status: "running" | "done" | "cancelled" | "failed";
  items: Array<{ name: string; path: string; bytes: number; kind: string }>;
  error: string | null;
  total: number;
  scanned: number;
  current: string | null;
  percent: number;
  startedAt: string;
}

interface FileTab {
  id: string;
  path: string;
  parent: string | null;
  entries: RemoteEntry[];
}

interface FilePin {
  label: string;
  path: string;
}

interface FileDrive {
  path: string;
  freeBytes: number;
  totalBytes: number;
  description: string;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function tabTitle(path: string): string {
  if (/^[A-Za-z]:\\$/.test(path)) return path;
  return path.split("\\").filter(Boolean).at(-1) ?? path;
}

export function FilesPage() {
  const { selected } = useHostPicker();
  const { confirm, prompt } = useConfirm();
  const [params, setParams] = useSearchParams();
  const [tabs, setTabs] = useState<FileTab[]>([]);
  const [activeId, setActiveId] = useState<string>("");
  const [pins, setPins] = useState<FilePin[]>([]);
  const [drives, setDrives] = useState<FileDrive[]>([]);
  const [userPins, setUserPins] = useState<FilePin[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [scan, setScan] = useState<SizeScan | null>(null);
  const scanSource = useRef<EventSource | null>(null);
  const uploadRef = useRef<HTMLInputElement>(null);

  const active = tabs.find((tab) => tab.id === activeId) ?? tabs[0];
  const path = active?.path ?? "C:\\";

  const persistUserPins = (next: FilePin[]) => {
    setUserPins(next);
    if (selected) localStorage.setItem(`dhd-file-pins-${selected.id}`, JSON.stringify(next));
  };

  const openPath = async (nextPath: string, reuse = true) => {
    if (!selected) return;
    setError(null);
    setLoading(true);
    const existing = reuse ? tabs.find((tab) => tab.path.toLowerCase() === nextPath.toLowerCase()) : undefined;
    try {
      const data = await api<{ path: string; parent: string | null; entries: RemoteEntry[] }>(
        `/api/hosts/${selected.id}/files?path=${encodeURIComponent(nextPath)}`,
      );
      if (existing) {
        setTabs((prev) => prev.map((tab) => (tab.id === existing.id ? { ...tab, path: data.path, parent: data.parent, entries: data.entries } : tab)));
        setActiveId(existing.id);
      } else if (active && reuse) {
        setTabs((prev) => prev.map((tab) => (tab.id === active.id ? { ...tab, path: data.path, parent: data.parent, entries: data.entries } : tab)));
      } else {
        const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        setTabs((prev) => [...prev, { id, path: data.path, parent: data.parent, entries: data.entries }]);
        setActiveId(id);
      }
      const nextParams = new URLSearchParams(params);
      nextParams.set("path", data.path);
      if (selected.id) nextParams.set("host", selected.id);
      setParams(nextParams, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      const fallbackPath = /^[A-Za-z]:\\?$/.test(nextPath) ? `${nextPath.slice(0, 2)}\\` : nextPath;
      if (existing) {
        setActiveId(existing.id);
      } else if (active && reuse) {
        setTabs((prev) => prev.map((tab) => (tab.id === active.id ? { ...tab, path: fallbackPath, entries: [] } : tab)));
      } else {
        const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        setTabs((prev) => [...prev, { id, path: fallbackPath, parent: null, entries: [] }]);
        setActiveId(id);
      }
    } finally {
      setLoading(false);
    }
  };

  const openInNewTab = async (nextPath: string) => {
    await openPath(nextPath, false);
  };

  useEffect(() => {
    if (!selected) return;
    setTabs([]);
    setActiveId("");
    const stored = localStorage.getItem(`dhd-file-pins-${selected.id}`);
    setUserPins(stored ? (JSON.parse(stored) as FilePin[]) : []);
    void api<{ pins: FilePin[]; drives: FileDrive[] }>(`/api/hosts/${selected.id}/files/places`)
      .then((data) => {
        setPins(data.pins);
        setDrives(data.drives);
      })
      .catch(() => {
        setPins([
          { label: "Desktop", path: `C:\\Users\\${selected.sshUsername}\\Desktop` },
          { label: "Downloads", path: `C:\\Users\\${selected.sshUsername}\\Downloads` },
          { label: "Documents", path: `C:\\Users\\${selected.sshUsername}\\Documents` },
          { label: "AppData\\Local", path: `C:\\Users\\${selected.sshUsername}\\AppData\\Local` },
          { label: "Temp", path: "C:\\Windows\\Temp" },
          { label: "C:\\ProgramData", path: "C:\\ProgramData" },
        ]);
        setDrives([{ path: "C:\\", freeBytes: 0, totalBytes: 0, description: "Local Disk" }]);
      });
    void openPath(params.get("path") || "C:\\", false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id]);

  const crumbs = useMemo(() => {
    const driveRoot = path.match(/^([A-Za-z]:)\\?/);
    if (driveRoot && /^[A-Za-z]:\\?$/.test(path)) {
      return [{ label: `${driveRoot[1]}\\`, path: `${driveRoot[1]}\\` }];
    }
    const parts = path.replace(/\\$/, "").split("\\");
    return parts.map((part, index) => ({
      label: index === 0 && /^[A-Za-z]:$/.test(part) ? `${part}\\` : part,
      path: index === 0 ? `${part}\\` : `${parts.slice(0, index + 1).join("\\")}`,
    }));
  }, [path]);

  const uploadFiles = async (files: FileList | File[]) => {
    if (!selected || !active) return;
    setUploading(true);
    try {
      for (const file of Array.from(files)) {
        const target = active.path.endsWith("\\") ? `${active.path}${file.name}` : `${active.path}\\${file.name}`;
        const res = await fetch(`/api/hosts/${selected.id}/files/upload?path=${encodeURIComponent(target)}`, {
          method: "PUT",
          credentials: "include",
          body: file,
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({ error: "Upload failed" }))) as { error?: string };
          throw new Error(data.error || "Upload failed");
        }
      }
      await openPath(active.path);
    } finally {
      setUploading(false);
    }
  };

  const renameEntry = async (entry: RemoteEntry) => {
    if (!selected || !active) return;
    const toName = await prompt({
      title: `Rename ${entry.type === "dir" ? "folder" : "file"}`,
      message: "Enter the new name. The item stays in the current folder.",
      target: entry.path,
      promptLabel: "New name",
      promptDefault: entry.name,
      confirmLabel: "Rename",
      danger: false,
    });
    if (!toName) return;
    const ok = await confirm({
      title: "Confirm rename",
      message: "This changes a name on the selected PC.",
      target: `${entry.path} → ${toName}`,
      confirmLabel: "Rename",
    });
    if (!ok) return;
    await api(`/api/hosts/${selected.id}/files/rename`, {
      method: "POST",
      body: JSON.stringify({ from: entry.path, toName }),
    });
    await openPath(active.path);
  };

  const deleteEntry = async (entry: RemoteEntry) => {
    if (!selected || !active) return;
    const ok = await confirm({
      title: `Delete ${entry.name}?`,
      message: "This permanently removes the item from the selected PC.",
      target: entry.path,
      confirmLabel: "Delete",
    });
    if (!ok) return;
    await api(`/api/hosts/${selected.id}/files/delete`, {
      method: "POST",
      body: JSON.stringify({ path: entry.path }),
    });
    await openPath(active.path);
  };

  const startScan = async (kind: "folder" | "bloat") => {
    if (!selected) return;
    const endpoint = kind === "bloat" ? `/api/hosts/${selected.id}/files/bloat` : `/api/hosts/${selected.id}/files/scan`;
    const data = await api<{ scan: SizeScan }>(endpoint, {
      method: "POST",
      body: JSON.stringify(kind === "bloat" ? {} : { path }),
    });
    setScan(data.scan);
    scanSource.current?.close();
    const source = new EventSource(`/api/files/scan/${data.scan.id}/stream`);
    scanSource.current = source;
    source.onmessage = (event) => {
      const payload = JSON.parse(event.data) as { scan: SizeScan };
      setScan(payload.scan);
      if (payload.scan.status !== "running") source.close();
    };
    source.onerror = () => source.close();
  };

  useEffect(() => {
    return () => {
      scanSource.current?.close();
    };
  }, []);

  const pinCurrent = async () => {
    const label = await prompt({
      title: "Pin this folder",
      message: "Add the current folder to Quick Access.",
      promptLabel: "Label",
      promptDefault: tabTitle(path),
      confirmLabel: "Pin",
      danger: false,
    });
    if (!label) return;
    persistUserPins([...userPins.filter((item) => item.path !== path), { label, path }]);
  };

  const maxBytes = Math.max(1, ...(scan?.items.map((item) => item.bytes) ?? [1]));

  return (
    <div className="flex flex-col md:min-h-[calc(100vh-8rem)]">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Files</h1>
          <p className="text-sm text-[var(--muted)]">Explorer-style SFTP browser with Quick Access, drives, and tabs.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button className="btn" onClick={() => void startScan("folder")}>
            Scan this folder
          </button>
          <button className="btn" onClick={() => void startScan("bloat")}>
            Quick Bloat Check
          </button>
          <button className="btn" onClick={() => void pinCurrent()}>
            Pin folder
          </button>
          <button className="btn md:hidden dhd-files-upload" disabled={!selected || !active} onClick={() => uploadRef.current?.click()}>
            Upload
          </button>
          <input
            ref={uploadRef}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => {
              const files = event.target.files;
              if (files && files.length > 0) {
                void uploadFiles(files).catch((err) => setError(err instanceof Error ? err.message : String(err)));
              }
              event.target.value = "";
            }}
          />
          <button
            className="btn"
            disabled={!selected}
            onClick={() => {
              if (!selected) return;
              void confirm({
                title: "Clear WebRTC cache?",
                message: "This deletes the dormant streamer binary in %TEMP%\\DarkHelpDesk-WebRTC on this PC. The next Connect will re-upload it.",
                target: `${selected.name} (${selected.hostname})`,
                confirmLabel: "Clear WebRTC Cache",
              }).then((ok) => {
                if (ok) void clearRemoteWebrtcCache(selected.id);
              });
            }}
          >
            Clear WebRTC Cache
          </button>
          <button
            className="btn"
            disabled={!selected}
            onClick={() => {
              if (!selected) return;
              void confirm({
                title: "Clear VNC cache?",
                message: "This deletes the dormant TightVNC binaries in %TEMP%\\DarkHelpDesk-VNC on this PC. The next Connect will re-upload them.",
                target: `${selected.name} (${selected.hostname})`,
                confirmLabel: "Clear VNC Cache",
              }).then((ok) => {
                if (ok) void clearRemoteVncCache(selected.id);
              });
            }}
          >
            Clear VNC Cache
          </button>
          {scan?.status === "running" ? (
            <button className="btn btn-danger" onClick={() => void api(`/api/files/scan/${scan.id}/cancel`, { method: "POST" })}>
              Cancel scan
            </button>
          ) : null}
        </div>
      </div>
      <StageLoader
        active={loading || uploading}
        stages={FILES_STAGES}
        label={uploading ? "Transferring files" : undefined}
        detail={uploading ? "Uploading into the current folder over SFTP" : "Listing the remote folder over SFTP"}
      />
      {error ? <p className="mb-3 text-sm text-[var(--danger)]">{error}</p> : null}
      <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[240px_1fr]">
        <aside className="panel overflow-auto p-3">
          <div className="mb-2 text-xs uppercase tracking-[0.16em] text-[var(--muted)]">Quick Access</div>
          <div className="mb-4 space-y-1">
            {[...pins, ...userPins].map((pin) => (
              <button key={`${pin.label}-${pin.path}`} className="block w-full truncate text-left text-sm hover:text-white" onClick={() => void openInNewTab(pin.path)}>
                {pin.label}
              </button>
            ))}
          </div>
          <div className="mb-2 text-xs uppercase tracking-[0.16em] text-[var(--muted)]">This PC</div>
          <div className="space-y-2">
            {drives.map((drive) => (
              <button key={drive.path} className="block w-full rounded-lg border border-[var(--line)] px-2 py-2 text-left hover:bg-[#1b212c]" onClick={() => void openInNewTab(drive.path)}>
                <div className="text-sm font-medium">{drive.path}</div>
                <div className="text-[11px] text-[var(--muted)]">
                  {drive.totalBytes > 0 ? `${formatBytes(drive.freeBytes)} free of ${formatBytes(drive.totalBytes)}` : drive.description || "Drive"}
                </div>
              </button>
            ))}
          </div>
        </aside>
        <section className="flex min-w-0 flex-col">
          <div className="mb-2 flex flex-wrap gap-1">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                className={`rounded-t-lg border border-[var(--line)] px-3 py-1.5 text-sm ${tab.id === active?.id ? "bg-[#1b2733] text-white" : "text-[var(--muted)]"}`}
                onClick={() => {
                  setActiveId(tab.id);
                  void openPath(tab.path);
                }}
              >
                {tabTitle(tab.path)}
                <span
                  className="ml-2 text-[var(--muted)]"
                  onClick={(event) => {
                    event.stopPropagation();
                    setTabs((prev) => {
                      const next = prev.filter((item) => item.id !== tab.id);
                      if (activeId === tab.id) setActiveId(next[0]?.id ?? "");
                      return next;
                    });
                  }}
                >
                  ×
                </span>
              </button>
            ))}
          </div>
          <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
            {crumbs.map((crumb, index) => (
              <span key={crumb.path} className="flex items-center gap-2">
                {index > 0 ? <span className="text-[var(--muted)]">/</span> : null}
                <button className="text-[var(--accent)]" onClick={() => void openPath(crumb.path)}>
                  {crumb.label}
                </button>
              </span>
            ))}
          </div>
          <div
            className="panel min-h-0 flex-1 overflow-auto p-3"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              void uploadFiles(e.dataTransfer.files).catch((err) => setError(err instanceof Error ? err.message : String(err)));
            }}
          >
            <div className="mb-2 text-sm text-[var(--muted)]">Drop files here to upload into the current folder.</div>
            <div className="grid gap-1">
              {(active?.entries ?? []).map((entry) => (
                <div key={entry.path} className="flex flex-wrap items-center justify-between gap-2 rounded px-2 py-1 hover:bg-[#1b212c]">
                  <button className="min-w-0 truncate text-left" onClick={() => (entry.type === "dir" ? void openPath(entry.path) : undefined)}>
                    {entry.type === "dir" ? "📁" : "📄"} {entry.name}
                  </button>
                  <div className="flex gap-2 text-sm text-[var(--muted)]">
                    <span>{entry.type === "file" ? formatBytes(entry.size) : "Folder"}</span>
                    {entry.type === "file" ? (
                      <a className="btn" href={`/api/hosts/${selected?.id}/files/download?path=${encodeURIComponent(entry.path)}`}>
                        Download
                      </a>
                    ) : null}
                    <button className="btn" onClick={() => void renameEntry(entry)}>
                      Rename
                    </button>
                    <button className="btn btn-danger" onClick={() => void deleteEntry(entry)}>
                      Delete
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
      {scan ? (
        <div className="panel mt-4 p-4">
          <div className="mb-2 flex justify-between text-sm">
            <span>Size scan · {scan.status}</span>
            {scan.status === "running" ? (
              <span>
                {scan.scanned}/{scan.total || "?"} · {scan.current ?? "Measuring folders"}
              </span>
            ) : null}
          </div>
          <ProgressBanner
            active={scan.status === "running"}
            label={scan.current ? `Measuring ${scan.current}` : "Scanning folder sizes"}
            percent={scan.percent}
            startedAt={scan.startedAt}
            detail={`${scan.scanned} of ${scan.total || "?"} top-level items`}
          />
          {scan.error ? <p className="text-sm text-[var(--danger)]">{scan.error}</p> : null}
          <div className="space-y-2">
            {scan.items.map((item) => (
              <div key={item.path}>
                <div className="mb-1 flex justify-between text-sm">
                  <span>{item.name}</span>
                  <span className="mono">{formatBytes(item.bytes)}</span>
                </div>
                <div className="h-2 rounded bg-[#0f131a]">
                  <div className="h-2 rounded bg-[var(--accent)]" style={{ width: `${Math.max(4, (item.bytes / maxBytes) * 100)}%` }} />
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
