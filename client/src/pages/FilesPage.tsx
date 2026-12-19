import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import { HostPicker, useHostPicker } from "../components/HostPicker";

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
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function FilesPage() {
  const { hosts, selected, setHost } = useHostPicker();
  const [params] = useSearchParams();
  const [path, setPath] = useState(params.get("path") || "C:\\");
  const [parent, setParent] = useState<string | null>(null);
  const [entries, setEntries] = useState<RemoteEntry[]>([]);
  const [pins, setPins] = useState<Record<string, string>>({
    "C:\\": "C:\\",
    Desktop: "C:\\Users\\Public\\Desktop",
    Downloads: "C:\\Users\\Public\\Downloads",
    "AppData\\Local": "C:\\Users\\Default\\AppData\\Local",
    Temp: "C:\\Windows\\Temp",
    "C:\\ProgramData": "C:\\ProgramData",
  });
  const [error, setError] = useState<string | null>(null);
  const [scan, setScan] = useState<SizeScan | null>(null);

  const load = async (nextPath = path) => {
    if (!selected) return;
    setError(null);
    setPath(nextPath);
    try {
      const data = await api<{ path: string; parent: string | null; entries: RemoteEntry[] }>(
        `/api/hosts/${selected.id}/files?path=${encodeURIComponent(nextPath)}`,
      );
      setPath(data.path);
      setParent(data.parent);
      setEntries(data.entries);
    } catch (err) {
      setEntries([]);
      setParent(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (!selected) return;
    void load(params.get("path") || "C:\\");
    const userRoot = `C:\\Users\\${selected.sshUsername}`;
    setPins({
      "C:\\": "C:\\",
      Desktop: `${userRoot}\\Desktop`,
      Downloads: `${userRoot}\\Downloads`,
      "AppData\\Local": `${userRoot}\\AppData\\Local`,
      Temp: "C:\\Windows\\Temp",
      "C:\\ProgramData": "C:\\ProgramData",
    });
    void api<{ pins: Record<string, string> }>(`/api/hosts/${selected.id}/files/pins`)
      .then((data) => setPins(data.pins))
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id]);

  const crumbs = useMemo(() => {
    const parts = path.replace(/\\$/, "").split("\\");
    return parts.map((part, index) => ({
      label: part,
      path: index === 0 ? `${part}\\` : `${parts.slice(0, index + 1).join("\\")}`,
    }));
  }, [path]);

  const folders = entries.filter((entry) => entry.type === "dir");

  const uploadFiles = async (files: FileList | File[]) => {
    if (!selected) return;
    for (const file of Array.from(files)) {
      const target = path.endsWith("\\") ? `${path}${file.name}` : `${path}\\${file.name}`;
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
    await load();
  };

  const startScan = async (kind: "folder" | "bloat") => {
    if (!selected) return;
    const endpoint = kind === "bloat" ? `/api/hosts/${selected.id}/files/bloat` : `/api/hosts/${selected.id}/files/scan`;
    const data = await api<{ scan: SizeScan }>(endpoint, {
      method: "POST",
      body: JSON.stringify(kind === "bloat" ? {} : { path }),
    });
    setScan(data.scan);
    const source = new EventSource(`/api/files/scan/${data.scan.id}/stream`);
    source.onmessage = (event) => {
      const payload = JSON.parse(event.data) as { scan: SizeScan };
      setScan(payload.scan);
      if (payload.scan.status !== "running") source.close();
    };
  };

  const maxBytes = Math.max(1, ...(scan?.items.map((item) => item.bytes) ?? [1]));

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Files</h1>
          <p className="text-sm text-[var(--muted)]">SFTP browser and one-level TreeSize Lite scanner.</p>
        </div>
        <HostPicker hosts={hosts} selected={selected} onChange={setHost} />
      </div>
      <div className="mb-3 flex flex-wrap gap-2">
        {Object.entries(pins).map(([label, pinPath]) => (
          <button key={label} className="btn" onClick={() => void load(pinPath)}>
            {label}
          </button>
        ))}
        <button className="btn" onClick={() => void startScan("folder")}>
          Scan this folder
        </button>
        <button className="btn" onClick={() => void startScan("bloat")}>
          Quick Bloat Check
        </button>
        {scan?.status === "running" ? (
          <button className="btn btn-danger" onClick={() => void api(`/api/files/scan/${scan.id}/cancel`, { method: "POST" })}>
            Cancel scan
          </button>
        ) : null}
      </div>
      <div className="mb-3 flex flex-wrap gap-2 text-sm">
        {crumbs.map((crumb) => (
          <button key={crumb.path} className="text-[var(--accent)]" onClick={() => void load(crumb.path)}>
            {crumb.label}
          </button>
        ))}
      </div>
      {error ? <p className="mb-3 text-sm text-[var(--danger)]">{error}</p> : null}
      <div className="grid gap-4 lg:grid-cols-[240px_1fr]">
        <aside className="panel p-3">
          <div className="mb-2 text-xs uppercase tracking-[0.16em] text-[var(--muted)]">Directory tree</div>
          {parent ? (
            <button className="mb-2 block text-sm text-[var(--accent)]" onClick={() => void load(parent)}>
              .. parent
            </button>
          ) : null}
          <div className="space-y-1">
            {folders.map((folder) => (
              <button key={folder.path} className="block w-full truncate text-left text-sm hover:text-white" onClick={() => void load(folder.path)}>
                {folder.name}
              </button>
            ))}
            {folders.length === 0 ? <div className="text-sm text-[var(--muted)]">No subfolders</div> : null}
          </div>
        </aside>
        <div
          className="panel p-3"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void uploadFiles(e.dataTransfer.files).catch((err) => setError(err instanceof Error ? err.message : String(err)));
          }}
        >
          <div className="mb-2 text-sm text-[var(--muted)]">Drop files here to upload into the current folder.</div>
          <div className="grid gap-1">
            {entries.map((entry) => (
              <div key={entry.path} className="flex flex-wrap items-center justify-between gap-2 rounded px-2 py-1 hover:bg-[#1b212c]">
                <button className="text-left" onClick={() => (entry.type === "dir" ? void load(entry.path) : undefined)}>
                  {entry.type === "dir" ? "📁" : "📄"} {entry.name}
                </button>
                <div className="flex gap-2 text-sm text-[var(--muted)]">
                  <span>{entry.type === "file" ? formatBytes(entry.size) : "Folder"}</span>
                  {entry.type === "file" ? (
                    <a className="btn" href={`/api/hosts/${selected?.id}/files/download?path=${encodeURIComponent(entry.path)}`}>
                      Download
                    </a>
                  ) : null}
                  <button
                    className="btn"
                    onClick={() => {
                      const toName = window.prompt("New name", entry.name);
                      if (!toName || !selected) return;
                      void api(`/api/hosts/${selected.id}/files/rename`, {
                        method: "POST",
                        body: JSON.stringify({ from: entry.path, toName }),
                      }).then(() => load());
                    }}
                  >
                    Rename
                  </button>
                  <button
                    className="btn btn-danger"
                    onClick={() => {
                      if (!selected || !window.confirm(`Delete ${entry.path}?`)) return;
                      void api(`/api/hosts/${selected.id}/files/delete`, {
                        method: "POST",
                        body: JSON.stringify({ path: entry.path }),
                      }).then(() => load());
                    }}
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
      {scan ? (
        <div className="panel mt-4 p-4">
          <div className="mb-2 flex justify-between text-sm">
            <span>Size scan · {scan.status}</span>
            {scan.status === "running" ? <span>Scanning one folder level…</span> : null}
          </div>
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
