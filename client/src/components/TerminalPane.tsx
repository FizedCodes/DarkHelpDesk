import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { FriendHost, JobRecord } from "../types";
import { useSilent } from "./SilentContext";

const SNIPPETS = [
  { label: "hostname", command: "hostname\r" },
  { label: "systeminfo", command: "systeminfo\r" },
  { label: "ipconfig /all", command: "ipconfig /all\r" },
  { label: "ZeroTier service", command: "powershell -NoProfile -Command \"Get-Service *ZeroTier*\"\r" },
];

const RUN_ACCEPT = ".bat,.cmd,.ps1,.py,.exe,.msi";

export function TerminalPane({
  host,
  fill = false,
  runThisNonce = 0,
  hideRunThisButton = false,
}: {
  host: FriendHost;
  fill?: boolean;
  runThisNonce?: number;
  hideRunThisButton?: boolean;
}) {
  const { silentMode } = useSilent();
  const mountRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState("Disconnected");
  const [routeLabel, setRouteLabel] = useState<string | null>(host.status?.activeRouteLabel ?? null);
  const [mirror, setMirror] = useState(false);
  const [connected, setConnected] = useState(false);
  const [progress, setProgress] = useState<{ stage: number; total: number; label: string; percent: number } | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [runOpen, setRunOpen] = useState(false);
  const [runFile, setRunFile] = useState<File | null>(null);
  const [runArgs, setRunArgs] = useState("");
  const [runSilentOverride, setRunSilentOverride] = useState<boolean | null>(null);
  const [runBusy, setRunBusy] = useState(false);
  const [runStatus, setRunStatus] = useState<string | null>(null);

  useEffect(() => {
    if (runThisNonce > 0) setRunOpen(true);
  }, [runThisNonce]);

  const disconnect = () => {
    socketRef.current?.close();
    socketRef.current = null;
    setConnected(false);
    setConnecting(false);
    setProgress(null);
    setStatus("Disconnected");
    setRouteLabel(null);
  };

  const connect = () => {
    disconnect();
    const term = termRef.current;
    if (!term) return;
    term.reset();
    const proto = window.location.protocol === "https:" ? "wss" : "ws";
    const url = `${proto}://${window.location.host}/ws/console?hostId=${encodeURIComponent(host.id)}${mirror ? "&mirror=1" : ""}`;
    const socket = new WebSocket(url);
    socketRef.current = socket;
    setStatus("Connecting...");
    setConnecting(true);
    setProgress({ stage: 1, total: 4, label: "Opening SOCKS5 tunnel", percent: 8 });
    socket.onopen = () => {
      if (socketRef.current !== socket) return;
      setConnected(true);
      fitRef.current?.fit();
      socket.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    };
    socket.onmessage = (event) => {
      if (socketRef.current !== socket) return;
      const msg = JSON.parse(String(event.data)) as {
        type: string;
        data?: string;
        message?: string;
        label?: string;
        stage?: number;
        total?: number;
        percent?: number;
      };
      if (msg.type === "data" && msg.data) term.write(msg.data);
      if (msg.type === "status" && msg.message) setStatus(msg.message);
      if (msg.type === "route" && msg.label) setRouteLabel(msg.label);
      if (msg.type === "progress" && msg.stage && msg.label) {
        setProgress({ stage: msg.stage, total: msg.total ?? 4, label: msg.label, percent: msg.percent ?? msg.stage * 25 });
        if (msg.stage >= 4 && (msg.percent ?? 0) >= 100) setConnecting(false);
      }
      if (msg.type === "error" && msg.message) {
        setConnecting(false);
        setProgress(null);
        setStatus(msg.message);
        term.writeln(`\r\n\x1b[31m${msg.message}\x1b[0m`);
      }
    };
    socket.onclose = () => {
      if (socketRef.current !== socket) return;
      setConnected(false);
      setConnecting(false);
      setProgress(null);
      setStatus((prev) => (prev === "Connecting..." ? "Connection closed" : prev === "Disconnected" ? prev : "Disconnected"));
    };
  };

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    const term = new Terminal({
      convertEol: true,
      cursorBlink: true,
      fontFamily: 'Consolas, "Cascadia Mono", monospace',
      fontSize: window.innerWidth < 768 ? 11 : 13,
      theme: { background: "#090b0f", foreground: "#d5deea" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(mount);
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;
    term.onData((data) => {
      if (socketRef.current?.readyState === WebSocket.OPEN) {
        socketRef.current.send(JSON.stringify({ type: "data", data }));
      }
    });
    const observer = new ResizeObserver(() => {
      fit.fit();
      if (socketRef.current?.readyState === WebSocket.OPEN) {
        socketRef.current.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      }
    });
    observer.observe(mount);
    connect();
    return () => {
      observer.disconnect();
      disconnect();
      term.dispose();
    };
    // Reconnect when the selected host changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host.id]);

  return (
    <div className={`flex flex-col ${fill ? "h-full min-h-0 gap-2" : "h-[calc(100vh-8rem)] gap-3"}`}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="text-sm text-[var(--muted)]">{status}</div>
        {routeLabel ? <span className="badge">via {routeLabel}</span> : null}
        <button className="btn" onClick={connect}>
          Reconnect
        </button>
        <button className="btn" onClick={disconnect}>
          Disconnect
        </button>
        {hideRunThisButton ? null : (
          <button className="btn" onClick={() => setRunOpen((open) => !open)}>
            Run This
          </button>
        )}
        {runStatus ? <span className="text-xs text-[var(--muted)]">{runStatus}</span> : null}
        <label className={`flex items-center gap-2 text-sm text-[var(--muted)] ${fill ? "" : "ml-auto"}`}>
          <input
            type="checkbox"
            checked={mirror}
            onChange={(e) => {
              const enabled = e.target.checked;
              setMirror(enabled);
              if (socketRef.current?.readyState === WebSocket.OPEN) {
                socketRef.current.send(JSON.stringify({ type: "mirror", enabled }));
              }
            }}
          />
          Mirror to live-session.log
        </label>
      </div>
      {runOpen ? (
        <div className="panel p-3">
          <div className="mb-2 text-sm font-medium">Run This</div>
          <p className="mb-2 text-xs text-[var(--muted)]">
            Upload a .bat, .cmd, .ps1, .py, .exe, or .msi and execute it on this PC. Output streams into Live Logs.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept={RUN_ACCEPT}
              className="w-full max-w-full text-xs"
              onChange={(event) => setRunFile(event.target.files?.[0] ?? null)}
            />
            <input
              className="input min-w-[14rem] flex-1 text-xs"
              value={runArgs}
              onChange={(event) => setRunArgs(event.target.value)}
              placeholder="Optional args, e.g. /S or /qn"
            />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-[var(--muted)]">
            <span>
              {(runSilentOverride ?? silentMode) ? "Silent (Zero Popups)" : "Visible"}
            </span>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={runSilentOverride ?? silentMode}
                onChange={(event) => setRunSilentOverride(event.target.checked)}
              />
              Silent for this run
            </label>
          </div>
          <div className="mt-3 flex gap-2">
            <button
              className="btn btn-accent"
              disabled={runBusy || !runFile}
              onClick={() => {
                if (!runFile) return;
                void (async () => {
                  setRunBusy(true);
                  setRunStatus("Uploading and running...");
                  try {
                    const silent = runSilentOverride ?? silentMode;
                    const params = new URLSearchParams({
                      filename: runFile.name,
                      args: runArgs,
                      silent: silent ? "true" : "false",
                    });
                    const res = await fetch(`/api/hosts/${host.id}/run-file?${params.toString()}`, {
                      method: "POST",
                      credentials: "include",
                      headers: { "Content-Type": "application/octet-stream" },
                      body: runFile,
                    });
                    const data = (await res.json().catch(() => ({ error: "Run This failed" }))) as {
                      error?: string;
                      job?: JobRecord;
                    };
                    if (!res.ok || !data.job) throw new Error(data.error || "Run This failed");
                    const started = Date.now();
                    let job = data.job;
                    while (job.state === "running" && Date.now() - started < 9 * 60_000) {
                      await new Promise((resolve) => window.setTimeout(resolve, 800));
                      const next = await api<{ job: JobRecord }>(`/api/jobs/${job.id}`);
                      job = next.job;
                    }
                    const result = job.result ?? {};
                    const exitCode = result.exitCode;
                    const stdout = typeof result.stdout === "string" ? result.stdout.trim() : "";
                    const snippet = stdout ? ` · ${stdout.slice(0, 80)}` : "";
                    setRunStatus(
                      job.state === "succeeded"
                        ? `Finished exit ${exitCode ?? 0}${snippet}`
                        : `Failed${job.error ? `: ${job.error}` : ""}${snippet}`,
                    );
                    if (termRef.current) {
                      termRef.current.writeln(`\r\n\x1b[36mRun This ${runFile.name}: ${job.state} exit=${String(exitCode ?? "")}\x1b[0m`);
                    }
                  } catch (err) {
                    setRunStatus(err instanceof Error ? err.message : String(err));
                  } finally {
                    setRunBusy(false);
                  }
                })();
              }}
            >
              {runBusy ? "Running..." : "Run"}
            </button>
            <button className="btn" onClick={() => setRunOpen(false)}>
              Close
            </button>
          </div>
        </div>
      ) : null}
      {connecting || (progress && progress.percent < 100) ? (
        <div className="panel p-3">
          <div className="mb-2 flex items-center justify-between text-sm">
            <span>
              Stage {progress?.stage ?? 1}/{progress?.total ?? 4}: {progress?.label ?? "Opening SOCKS5 tunnel"}
            </span>
            <span className="text-xs text-[var(--muted)]">{Math.round(progress?.percent ?? 8)}%</span>
          </div>
          <div className="ssh-steps mb-2">
            {["Opening SOCKS5 tunnel", "SSH handshake", "Authenticating", "Shell ready"].map((label, index) => (
              <div key={label} className={`ssh-step ${(progress?.stage ?? 1) > index + 1 ? "ssh-step-done" : (progress?.stage ?? 1) === index + 1 ? "ssh-step-active" : ""}`}>
                {index + 1}. {label}
              </div>
            ))}
          </div>
          <div className="h-2 overflow-hidden rounded bg-[#0f131a]">
            <div className="h-2 rounded bg-[var(--accent)]" style={{ width: `${Math.max(6, progress?.percent ?? 8)}%` }} />
          </div>
        </div>
      ) : null}
      <div className={`terminal-snippets flex gap-2 ${fill ? "overflow-x-auto pb-1" : "flex-wrap"}`}>
        {SNIPPETS.map((snippet) => (
          <button
            key={snippet.label}
            className="btn mono shrink-0 text-xs"
            disabled={!connected}
            onClick={() => socketRef.current?.send(JSON.stringify({ type: "data", data: snippet.command }))}
          >
            {snippet.label}
          </button>
        ))}
      </div>
      <div ref={mountRef} className={`panel min-h-0 flex-1 overflow-hidden ${fill ? "min-h-[8rem]" : ""}`} />
    </div>
  );
}
