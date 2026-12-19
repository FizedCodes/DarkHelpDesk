import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, archiveRawUrl } from "../api";
import { Lightbox } from "../components/Lightbox";
import type { ArchiveFriend, CaptureMetadata } from "../types";

export function ArchivesPage() {
  const [params] = useSearchParams();
  const friendFilter = params.get("friend") ?? "";
  const [friends, setFriends] = useState<ArchiveFriend[]>([]);
  const [logRoot, setLogRoot] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [sessionView, setSessionView] = useState<{ folder: string; id: string; files: string[]; metadata: CaptureMetadata | null } | null>(null);
  const [text, setText] = useState("");
  const [lightbox, setLightbox] = useState<string | null>(null);

  useEffect(() => {
    void api<{ friends: ArchiveFriend[]; logRoot: string }>("/api/archives").then((data) => {
      setFriends(data.friends);
      setLogRoot(data.logRoot);
    });
  }, []);

  const visible = useMemo(
    () => (friendFilter ? friends.filter((friend) => friend.folder === friendFilter) : friends),
    [friends, friendFilter],
  );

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

  const openSession = async (folder: string, session: ArchiveFriend["sessions"][number]) => {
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

  return (
    <div>
      <h1 className="text-2xl font-semibold">Archive Browser</h1>
      <p className="mb-4 text-sm text-[var(--muted)] mono">{logRoot}</p>
      <div className="grid gap-4 lg:grid-cols-[280px_1fr]">
        <div className="panel max-h-[75vh] overflow-auto p-3">
          {visible.length === 0 ? <div className="text-sm text-[var(--muted)]">No archived sessions yet.</div> : null}
          {visible.map((friend) => (
            <div key={friend.folder} className="mb-3">
              <div className="mb-1 text-sm font-semibold">{friend.folder}</div>
              {friend.sessions.map((session) => {
                const empty = session.empty || session.files.length === 0;
                const failed = session.failed && (session.screenshots?.length ?? 0) === 0 && !session.files.some((file) => file.endsWith(".log"));
                return (
                  <div key={session.id} className={`mb-2 ml-2 ${empty || failed ? "opacity-60" : ""}`}>
                    <button className="mono text-xs text-[var(--accent)]" onClick={() => void openSession(friend.folder, session)}>
                      {session.id}
                      {empty ? " · empty" : failed ? " · failed capture" : session.screenshots && session.screenshots.length > 1 ? ` · ${session.screenshots.length} monitors` : ""}
                    </button>
                    {session.files.map((file) => {
                      const rel = `${friend.folder}/${session.id}/${file}`;
                      return (
                        <button key={rel} className="block w-full truncate rounded px-2 py-1 text-left text-sm hover:bg-[#1b212c]" onClick={() => void openFile(rel)}>
                          {file}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          ))}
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
      {lightbox ? <Lightbox src={lightbox} onClose={() => setLightbox(null)} /> : null}
    </div>
  );
}
