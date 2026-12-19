import RFB from "@novnc/novnc";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { api, archiveRawUrl } from "../api";
import { useHostPicker } from "../components/HostPicker";
import { Lightbox } from "../components/Lightbox";
import { ProgressBanner } from "../components/ProgressBanner";
import { withHostParam } from "../hostQuery";
import type { JobRecord } from "../types";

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

interface VncProgress {
  id: string;
  status: "running" | "succeeded" | "failed";
  stage: string;
  label: string;
  percent: number;
  startedAt: string;
  error: string | null;
  sessionId: string | null;
  password: string | null;
  monitors: MonitorBounds[];
}

export function DesktopPage({ popout = false }: { popout?: boolean }) {
  const { selected } = useHostPicker();
  const screenRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const [tools, setTools] = useState<ToolsStatus | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [status, setStatus] = useState("Idle");
  const [viewOnly, setViewOnly] = useState(false);
  const [quality, setQuality] = useState(6);
  const [monitors, setMonitors] = useState<MonitorBounds[]>([]);
  const [monitor, setMonitor] = useState("all");
  const [layout, setLayout] = useState<"native" | "side">("native");
  const [clipboard, setClipboard] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [progress, setProgress] = useState<VncProgress | null>(null);
  const [shots, setShots] = useState<string[]>([]);
  const [shotStatus, setShotStatus] = useState("");
  const [shotRunning, setShotRunning] = useState(false);
  const [shotStarted, setShotStarted] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<string | null>(null);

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

  const attachViewer = (started: { sessionId: string; password: string; monitors: MonitorBounds[] }) => {
    if (!screenRef.current) return;
    setSessionId(started.sessionId);
    setMonitors(started.monitors);
    setProgress((prev) => (prev ? { ...prev, stage: "viewer", label: "Connecting VNC viewer", percent: 96 } : prev));
    const proto = window.location.protocol === "https:" ? "wss" : "ws";
    const url = `${proto}://${window.location.host}/ws/vnc?sessionId=${encodeURIComponent(started.sessionId)}`;
    const rfb = new RFB(screenRef.current, url, { credentials: { password: started.password } });
    rfb.scaleViewport = true;
    rfb.viewOnly = viewOnly;
    rfb.qualityLevel = quality;
    rfb.addEventListener("connect", () => {
      setStatus("Remote Desktop connected");
      setConnecting(false);
      setProgress((prev) => (prev ? { ...prev, percent: 100, label: "Remote Desktop connected" } : prev));
    });
    rfb.addEventListener("disconnect", () => {
      setStatus("Remote Desktop disconnected");
      setConnecting(false);
    });
    rfb.addEventListener("clipboard", (event) => {
      if (event.detail?.text) setClipboard(event.detail.text);
    });
    rfbRef.current = rfb;
  };

  const connect = async () => {
    if (!selected || !screenRef.current) return;
    await disconnect();
    setConnecting(true);
    setStatus("Checking VNC tools → Uploading portable TightVNC → Starting temporary VNC service → Opening SSH tunnel → Connecting VNC viewer");
    try {
      const started = await api<{ progress: VncProgress }>(`/api/hosts/${selected.id}/vnc/start?progress=1`, {
        method: "POST",
        body: JSON.stringify({ progress: true }),
      });
      setProgress(started.progress);
      await new Promise<void>((resolve, reject) => {
        const source = new EventSource(`/api/vnc/progress/${started.progress.id}/stream`);
        source.onmessage = (event) => {
          const payload = JSON.parse(event.data) as { progress: VncProgress };
          setProgress(payload.progress);
          setStatus(payload.progress.label);
          if (payload.progress.status === "failed") {
            source.close();
            reject(new Error(payload.progress.error || "Remote Desktop failed"));
          }
          if (payload.progress.status === "succeeded" && payload.progress.sessionId && payload.progress.password) {
            source.close();
            attachViewer({
              sessionId: payload.progress.sessionId,
              password: payload.progress.password,
              monitors: payload.progress.monitors,
            });
            resolve();
          }
        };
        source.onerror = () => {
          source.close();
          reject(new Error("Lost VNC progress stream"));
        };
      });
    } catch (err) {
      setConnecting(false);
      setStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const grabScreenshot = async () => {
    if (!selected) return;
    setShotRunning(true);
    setShotStarted(new Date().toISOString());
    setShotStatus("Capturing displays...");
    setShots([]);
    try {
      const data = await api<{ job: JobRecord }>(`/api/hosts/${selected.id}/screenshot`, { method: "POST" });
      const poll = async () => {
        const current = await api<{ job: JobRecord }>(`/api/jobs/${data.job.id}`);
        const last = current.job.lines.at(-1);
        if (last) setShotStatus(last.replace(/^\[[^\]]+\]\s*/, ""));
        if (current.job.state === "running") {
          setTimeout(() => void poll(), 800);
          return;
        }
        setShotRunning(false);
        if (current.job.state === "failed") {
          setShotStatus(current.job.error || "Screenshot failed");
          return;
        }
        setShots(current.job.screenshots);
        setShotStatus(`Captured ${current.job.screenshots.length} monitor(s)`);
      };
      void poll();
    } catch (err) {
      setShotRunning(false);
      setShotStatus(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (rfbRef.current) rfbRef.current.viewOnly = viewOnly;
  }, [viewOnly]);

  useEffect(() => {
    if (rfbRef.current) rfbRef.current.qualityLevel = quality;
  }, [quality]);

  useEffect(
    () => () => {
      void disconnect();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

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

  const sideBySide = layout === "side" && monitor === "all" && monitors.length > 1;
  const popoutHref = selected ? withHostParam("/desktop", selected.id, { popout: "1" }) : "/desktop?popout=1";

  const monitorBoxes = useMemo(() => monitors, [monitors]);

  return (
    <div className={`flex flex-col gap-3 ${popout ? "h-full" : "h-[calc(100vh-8rem)]"}`}>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Remote Desktop</h1>
          <p className="text-sm text-[var(--muted)]">SSH-tunneled VNC to 127.0.0.1:5900 on the friend PC.</p>
        </div>
      </div>
      {tools && !tools.ready ? <div className="panel p-3 text-sm text-[var(--warn)]">{tools.hint}</div> : null}
      <ProgressBanner
        active={connecting}
        label={progress?.label ?? "Starting Remote Desktop"}
        percent={progress?.percent}
        startedAt={progress?.startedAt}
        detail="Checking VNC tools → Uploading portable TightVNC → Starting temporary VNC service → Opening SSH tunnel → Connecting VNC viewer"
      />
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn btn-accent" onClick={() => void connect()} disabled={!selected || connecting}>
          Connect
        </button>
        <button className="btn" onClick={() => void disconnect()}>
          Disconnect
        </button>
        {!popout ? (
          <a className="btn" href={popoutHref} target="_blank" rel="noreferrer">
            Pop out
          </a>
        ) : null}
        <button
          className="btn"
          onClick={() => {
            const node = stageRef.current;
            if (!node) return;
            if (document.fullscreenElement) void document.exitFullscreen();
            else void node.requestFullscreen();
          }}
        >
          Fullscreen
        </button>
        <button className="btn" onClick={() => void grabScreenshot()} disabled={!selected || shotRunning}>
          Grab Screenshot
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
        <div className="text-sm text-[var(--muted)]">{status}</div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button className={`monitor-box ${monitor === "all" ? "monitor-box-active" : ""}`} onClick={() => setMonitor("all")}>
          <div className="text-xs font-semibold">All</div>
          <div className="text-[10px] text-[var(--muted)]">{monitors.length || 0} displays</div>
        </button>
        {monitorBoxes.map((item, index) => (
          <button
            key={item.id}
            className={`monitor-box ${monitor === item.id ? "monitor-box-active" : ""}`}
            onClick={() => setMonitor(item.id)}
          >
            <div className="text-xs font-semibold">
              {index + 1}
              {item.primary ? <span className="badge ml-1 text-[10px]">Primary</span> : null}
            </div>
            <div className="text-[10px] text-[var(--muted)]">
              {item.width}×{item.height}
            </div>
          </button>
        ))}
        {monitors.length > 1 ? (
          <div className="inline-flex overflow-hidden rounded-lg border border-[var(--line)]">
            <button className={`px-3 py-1.5 text-sm ${layout === "native" ? "bg-[#1b2733] text-white" : "text-[var(--muted)]"}`} onClick={() => setLayout("native")}>
              Native layout
            </button>
            <button className={`px-3 py-1.5 text-sm ${layout === "side" ? "bg-[#1b2733] text-white" : "text-[var(--muted)]"}`} onClick={() => setLayout("side")}>
              Side-by-side
            </button>
          </div>
        ) : null}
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
      <div ref={stageRef} className="panel relative min-h-0 flex-1 overflow-hidden bg-black">
        {sideBySide ? (
          <div className="absolute inset-0 z-10 flex gap-2 overflow-auto bg-black p-2">
            {monitors.map((item) => (
              <button
                key={item.id}
                className="relative min-w-[280px] flex-1 overflow-hidden rounded border border-[var(--line)]"
                onClick={() => {
                  setMonitor(item.id);
                  setLayout("native");
                }}
              >
                <div className="absolute left-2 top-2 z-10 rounded bg-black/60 px-2 py-0.5 text-[10px]">
                  {item.width}×{item.height}
                  {item.primary ? " · Primary" : ""}
                </div>
                <MonitorTile source={screenRef} monitor={item} virtual={virtual} />
              </button>
            ))}
          </div>
        ) : null}
        <div className={`h-full w-full ${sideBySide ? "pointer-events-none opacity-0" : ""}`} style={sideBySide ? undefined : cropStyle}>
          <div ref={screenRef} className="h-full w-full" />
        </div>
      </div>
      {sideBySide ? (
        <p className="text-xs text-[var(--muted)]">
          Side-by-side keeps every monitor visible without the Windows stagger. Switch back to Native layout for pixel-accurate placement, or pick a single display.
        </p>
      ) : null}
      <ProgressBanner active={shotRunning} label="Grabbing silent screenshot" startedAt={shotStarted} detail={shotStatus} />
      {shots.length > 0 ? (
        <div className="panel p-3">
          <div className="mb-2 flex items-center justify-between text-sm">
            <span>{shotStatus}</span>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {shots.map((rel) => (
              <div key={rel} className="overflow-hidden rounded-lg border border-[var(--line)]">
                <button className="block w-full" onClick={() => setLightbox(archiveRawUrl(rel))}>
                  <img src={archiveRawUrl(rel)} alt={rel} className="w-full" />
                </button>
                <div className="flex justify-end gap-2 p-2">
                  <button className="btn text-xs" onClick={() => setLightbox(archiveRawUrl(rel))}>
                    Expand
                  </button>
                  <a className="btn text-xs" href={archiveRawUrl(rel)} download>
                    Download
                  </a>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {lightbox ? <Lightbox src={lightbox} onClose={() => setLightbox(null)} /> : null}
    </div>
  );
}

function MonitorTile({
  source,
  monitor,
  virtual,
}: {
  source: RefObject<HTMLDivElement | null>;
  monitor: MonitorBounds;
  virtual: { minX: number; minY: number; maxX: number; maxY: number };
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let frame = 0;
    const draw = () => {
      const canvas = canvasRef.current;
      const src = source.current?.querySelector("canvas");
      if (canvas && src && src.width > 0 && src.height > 0) {
        const ctx = canvas.getContext("2d");
        if (ctx) {
          canvas.width = monitor.width;
          canvas.height = monitor.height;
          const scaleX = src.width / Math.max(1, virtual.maxX - virtual.minX);
          const scaleY = src.height / Math.max(1, virtual.maxY - virtual.minY);
          ctx.drawImage(
            src,
            (monitor.x - virtual.minX) * scaleX,
            (monitor.y - virtual.minY) * scaleY,
            monitor.width * scaleX,
            monitor.height * scaleY,
            0,
            0,
            monitor.width,
            monitor.height,
          );
        }
      }
      frame = window.requestAnimationFrame(draw);
    };
    frame = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(frame);
  }, [monitor, source, virtual]);

  return <canvas ref={canvasRef} className="h-full w-full object-contain" />;
}
