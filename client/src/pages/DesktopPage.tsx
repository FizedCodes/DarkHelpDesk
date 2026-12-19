import RFB from "@novnc/novnc";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { HostPicker, useHostPicker } from "../components/HostPicker";

interface MonitorBounds {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
}

interface ToolsStatus {
  ready: boolean;
  hint: string;
  dir: string;
}

export function DesktopPage() {
  const { hosts, selected, setHost } = useHostPicker();
  const screenRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const [tools, setTools] = useState<ToolsStatus | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [status, setStatus] = useState("Idle");
  const [viewOnly, setViewOnly] = useState(false);
  const [quality, setQuality] = useState(6);
  const [monitors, setMonitors] = useState<MonitorBounds[]>([]);
  const [monitor, setMonitor] = useState("all");
  const [clipboard, setClipboard] = useState("");

  useEffect(() => {
    void api<ToolsStatus>("/api/vnc/tools").then(setTools);
  }, []);

  const disconnect = async () => {
    rfbRef.current?.disconnect();
    rfbRef.current = null;
    if (selected && sessionId) {
      await api(`/api/hosts/${selected.id}/vnc/stop`, { method: "POST", body: JSON.stringify({ sessionId }) }).catch(() => undefined);
    }
    setSessionId(null);
    setStatus("Disconnected");
  };

  const connect = async () => {
    if (!selected || !screenRef.current) return;
    await disconnect();
    setStatus("Starting temporary VNC service...");
    try {
      const started = await api<{ sessionId: string; password: string; monitors: MonitorBounds[] }>(`/api/hosts/${selected.id}/vnc/start`, {
        method: "POST",
      });
      setSessionId(started.sessionId);
      setMonitors(started.monitors);
      const proto = window.location.protocol === "https:" ? "wss" : "ws";
      const url = `${proto}://${window.location.host}/ws/vnc?sessionId=${encodeURIComponent(started.sessionId)}`;
      const rfb = new RFB(screenRef.current, url, { credentials: { password: started.password } });
      rfb.scaleViewport = true;
      rfb.viewOnly = viewOnly;
      rfb.qualityLevel = quality;
      rfb.addEventListener("connect", () => setStatus("Remote Desktop connected"));
      rfb.addEventListener("disconnect", () => setStatus("Remote Desktop disconnected"));
      rfb.addEventListener("clipboard", (event) => {
        if (event.detail?.text) setClipboard(event.detail.text);
      });
      rfbRef.current = rfb;
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (rfbRef.current) rfbRef.current.viewOnly = viewOnly;
  }, [viewOnly]);

  useEffect(() => {
    if (rfbRef.current) rfbRef.current.qualityLevel = quality;
  }, [quality]);

  useEffect(() => () => {
    void disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedMonitor = monitors.find((item) => item.id === monitor);
  const virtual = monitors.reduce(
    (acc, item) => ({
      minX: Math.min(acc.minX, item.x),
      minY: Math.min(acc.minY, item.y),
      maxX: Math.max(acc.maxX, item.x + item.width),
      maxY: Math.max(acc.maxY, item.y + item.height),
    }),
    { minX: 0, minY: 0, maxX: 1, maxY: 1 },
  );
  const cropStyle =
    selectedMonitor && monitor !== "all"
      ? {
          width: `${((virtual.maxX - virtual.minX) / selectedMonitor.width) * 100}%`,
          height: `${((virtual.maxY - virtual.minY) / selectedMonitor.height) * 100}%`,
          transform: `translate(${(-selectedMonitor.x / (virtual.maxX - virtual.minX)) * 100}%, ${(-selectedMonitor.y / (virtual.maxY - virtual.minY)) * 100}%)`,
          transformOrigin: "top left",
        }
      : undefined;

  return (
    <div className="flex h-[calc(100vh-8rem)] flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Remote Desktop</h1>
          <p className="text-sm text-[var(--muted)]">SSH-tunneled VNC to 127.0.0.1:5900 on the friend PC.</p>
        </div>
        <HostPicker hosts={hosts} selected={selected} onChange={setHost} />
      </div>
      {tools && !tools.ready ? <div className="panel p-3 text-sm text-[var(--warn)]">{tools.hint}</div> : null}
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn btn-accent" onClick={() => void connect()} disabled={!selected}>
          Connect
        </button>
        <button className="btn" onClick={() => void disconnect()}>
          Disconnect
        </button>
        <label className="flex items-center gap-2 text-sm text-[var(--muted)]">
          <input type="checkbox" checked={viewOnly} onChange={(e) => setViewOnly(e.target.checked)} />
          View-Only
        </label>
        <button className="btn" onClick={() => rfbRef.current?.sendCtrlAltDel()}>
          Ctrl+Alt+Del
        </button>
        <label className="text-sm text-[var(--muted)]">
          Quality
          <select className="input ml-2 inline-block w-24" value={quality} onChange={(e) => setQuality(Number(e.target.value))}>
            {[1, 3, 6, 9].map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
        <select className="input w-40" value={monitor} onChange={(e) => setMonitor(e.target.value)}>
          <option value="all">All</option>
          {monitors.map((item, index) => (
            <option key={item.id} value={item.id}>
              Monitor {index + 1}
            </option>
          ))}
        </select>
        <div className="text-sm text-[var(--muted)]">{status}</div>
      </div>
      <div className="flex gap-2">
        <input className="input" value={clipboard} onChange={(e) => setClipboard(e.target.value)} placeholder="Clipboard" />
        <button className="btn" onClick={() => rfbRef.current?.clipboardPasteFrom(clipboard)}>
          Send clipboard
        </button>
        <button
          className="btn"
          onClick={() => {
            void navigator.clipboard.readText().then((text) => {
              setClipboard(text);
              rfbRef.current?.clipboardPasteFrom(text);
            });
          }}
        >
          Sync local clipboard
        </button>
      </div>
      <div className="panel relative min-h-0 flex-1 overflow-hidden">
        <div className="h-full w-full" style={cropStyle}>
          <div ref={screenRef} className="h-full w-full" />
        </div>
      </div>
    </div>
  );
}
