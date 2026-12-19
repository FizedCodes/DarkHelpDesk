import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, archiveRawUrl } from "../api";
import { Lightbox } from "../components/Lightbox";
import type { ArchiveFriend } from "../types";

export function ArchivesPage() {
  const [params] = useSearchParams();
  const friendFilter = params.get("friend") ?? "";
  const [friends, setFriends] = useState<ArchiveFriend[]>([]);
  const [logRoot, setLogRoot] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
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
    setSelected(rel);
    if (/\.(png|jpg|jpeg|webp|gif)$/i.test(rel)) {
      setText("");
      return;
    }
    const data = await api<{ text: string }>(`/api/archives/file?path=${encodeURIComponent(rel)}`);
    setText(data.text);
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
              {friend.sessions.map((session) => (
                <div key={session.id} className="mb-2 ml-2">
                  <div className="mono text-xs text-[var(--muted)]">{session.id}</div>
                  {session.files.map((file) => {
                    const rel = `${friend.folder}/${session.id}/${file}`;
                    return (
                      <button key={rel} className="block w-full truncate rounded px-2 py-1 text-left text-sm hover:bg-[#1b212c]" onClick={() => void openFile(rel)}>
                        {file}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          ))}
        </div>
        <div className="panel min-h-[50vh] p-4">
          {!selected ? <div className="text-[var(--muted)]">Select a session file to preview.</div> : null}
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
