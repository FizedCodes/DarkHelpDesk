import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import type { FriendHost } from "../types";

const SNIPPETS = [
  { label: "hostname", command: "hostname\r" },
  { label: "systeminfo", command: "systeminfo\r" },
  { label: "ipconfig /all", command: "ipconfig /all\r" },
  { label: "ZeroTier service", command: "powershell -NoProfile -Command \"Get-Service *ZeroTier*\"\r" },
];

export function TerminalPane({ host }: { host: FriendHost }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState("Disconnected");
  const [routeLabel, setRouteLabel] = useState<string | null>(
    host.status?.activeRouteLabel ?? (host.routeOverride === "grokbot" ? "Grok Bot" : host.routeOverride === "lab" ? "Lab" : null),
  );
  const [mirror, setMirror] = useState(false);
  const [connected, setConnected] = useState(false);

  const disconnect = () => {
    socketRef.current?.close();
    socketRef.current = null;
    setConnected(false);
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
    socket.onopen = () => {
      setConnected(true);
      fitRef.current?.fit();
      socket.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    };
    socket.onmessage = (event) => {
      const msg = JSON.parse(String(event.data)) as { type: string; data?: string; message?: string; label?: string };
      if (msg.type === "data" && msg.data) term.write(msg.data);
      if (msg.type === "status" && msg.message) setStatus(msg.message);
      if (msg.type === "route" && msg.label) setRouteLabel(msg.label);
      if (msg.type === "error" && msg.message) {
        setStatus(msg.message);
        term.writeln(`\r\n\x1b[31m${msg.message}\x1b[0m`);
      }
    };
    socket.onclose = () => {
      setConnected(false);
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
      fontSize: 13,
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
    <div className="flex h-[calc(100vh-8rem)] flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="text-sm text-[var(--muted)]">{status}</div>
        {routeLabel ? <span className="badge">via {routeLabel}</span> : null}
        <button className="btn" onClick={connect}>
          Reconnect
        </button>
        <button className="btn" onClick={disconnect}>
          Disconnect
        </button>
        <label className="ml-auto flex items-center gap-2 text-sm text-[var(--muted)]">
          <input
            type="checkbox"
            checked={mirror}
            onChange={(e) => {
              const enabled = e.target.checked;
              setMirror(enabled);
              socketRef.current?.send(JSON.stringify({ type: "mirror", enabled }));
            }}
          />
          Mirror to live-session.log
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        {SNIPPETS.map((snippet) => (
          <button
            key={snippet.label}
            className="btn mono text-xs"
            disabled={!connected}
            onClick={() => socketRef.current?.send(JSON.stringify({ type: "data", data: snippet.command }))}
          >
            {snippet.label}
          </button>
        ))}
      </div>
      <div ref={mountRef} className="panel min-h-0 flex-1 overflow-hidden" />
    </div>
  );
}
