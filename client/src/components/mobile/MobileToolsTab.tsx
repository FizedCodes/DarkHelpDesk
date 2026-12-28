import { useState } from "react";
import { Link } from "react-router-dom";
import { withHostParam } from "../../hostQuery";
import { clearRemoteVncCache, clearRemoteWebrtcCache } from "../../remoteCache";
import type { FriendHost } from "../../types";
import { useConfirm } from "../ConfirmDialog";
import { useRelay } from "../RelayContext";

const TOOLS: Array<{ to: string; label: string; extra?: Record<string, string> }> = [
  { to: "/files", label: "Files (SFTP)" },
  { to: "/processes", label: "Processes" },
  { to: "/network", label: "Network Check", extra: { run: "1" } },
  { to: "/tunnel", label: "LAN Tunnel" },
  { to: "/archives", label: "Archives" },
  { to: "/settings", label: "Settings" },
];

export function MobileToolsTab({ host }: { host: FriendHost }) {
  const { relayEnabled, toggleRelay } = useRelay();
  const { confirm } = useConfirm();
  const [cacheOpen, setCacheOpen] = useState(false);

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">PC Tools</h2>
        <button className={`badge ${relayEnabled ? "badge-online" : ""}`} onClick={() => void toggleRelay()} title="Low-Data Mode">
          {relayEnabled ? "Low-Data ON" : "Low-Data OFF"}
        </button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        {TOOLS.map((tool) => (
          <Link
            key={tool.to}
            className="panel flex min-h-[4.5rem] items-center justify-center px-3 py-4 text-center text-sm font-medium"
            to={withHostParam(tool.to, host.id, tool.extra)}
          >
            {tool.label}
          </Link>
        ))}
        <button className="panel flex min-h-[4.5rem] items-center justify-center px-3 py-4 text-center text-sm font-medium" onClick={() => setCacheOpen(true)}>
          Clear Cache
        </button>
      </div>

      {cacheOpen ? (
        <div className="mobile-sheet" onClick={() => setCacheOpen(false)}>
          <div className="mobile-sheet-card" onClick={(event) => event.stopPropagation()}>
            <div className="mb-3 font-semibold">Clear Cache</div>
            <button
              className="btn mb-2 w-full"
              onClick={() => {
                void confirm({
                  title: "Clear WebRTC cache?",
                  message: "This deletes the dormant streamer binary in %TEMP%\\DarkHelpDesk-WebRTC on this PC. The next Connect will re-upload it.",
                  target: `${host.name} (${host.hostname})`,
                  confirmLabel: "Clear WebRTC Cache",
                }).then((ok) => {
                  if (ok) void clearRemoteWebrtcCache(host.id);
                  setCacheOpen(false);
                });
              }}
            >
              Clear WebRTC Cache
            </button>
            <button
              className="btn w-full"
              onClick={() => {
                void confirm({
                  title: "Clear VNC cache?",
                  message: "This deletes the dormant TightVNC binaries in %TEMP%\\DarkHelpDesk-VNC on this PC. The next Connect will re-upload them.",
                  target: `${host.name} (${host.hostname})`,
                  confirmLabel: "Clear VNC Cache",
                }).then((ok) => {
                  if (ok) void clearRemoteVncCache(host.id);
                  setCacheOpen(false);
                });
              }}
            >
              Clear VNC Cache
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
