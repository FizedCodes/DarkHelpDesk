import type { LanDevice } from "../lanHost";

export function LanDiscoveryPanel({
  devices,
  timedOut = false,
  sshUser,
  onSshUser,
  onAdd,
  onHeadless,
  onClose,
}: {
  devices: LanDevice[];
  timedOut?: boolean;
  sshUser: string;
  onSshUser: (value: string) => void;
  onAdd: (device: LanDevice) => void;
  onHeadless: (device: LanDevice) => void;
  onClose: () => void;
}) {
  return (
    <div className="panel mt-4 p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="font-semibold">LAN devices</h2>
        <button className="btn" onClick={onClose}>
          Close
        </button>
      </div>
      <label className="mb-3 block text-sm">
        SSH user
        <input className="input mt-1" value={sshUser} onChange={(event) => onSshUser(event.target.value)} placeholder="Administrator" />
      </label>
      {timedOut ? (
        <p className="mb-3 text-sm text-[var(--warn,var(--muted))]">
          LAN scan timed out. Showing partial results from devices that answered in time.
        </p>
      ) : null}
      {devices.length === 0 && !timedOut ? <p className="text-sm text-[var(--muted)]">No LAN devices responded on this subnet.</p> : null}
      {devices.length === 0 && timedOut ? (
        <p className="text-sm text-[var(--muted)]">The scan ended before any LAN devices could be listed. Try Scan LAN again.</p>
      ) : null}
      <div className="space-y-2">
        {devices.map((device) => (
          <div key={device.ip} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--line)] px-3 py-2">
            <div className="min-w-0">
              <div className="mono font-medium">{device.ip}</div>
              <div className="truncate text-xs text-[var(--muted)]">
                {device.hostname ?? "Unknown host"} · {device.mac ?? "No MAC"}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className={`badge ${device.sshOpen && !device.alreadyInFleet ? "badge-online" : ""}`}>
                {device.alreadyInFleet ? "In Fleet" : device.sshOpen ? "SSH Ready" : "No SSH"}
              </span>
              {device.sshOpen ? (
                <button className="btn" onClick={() => onHeadless(device)}>
                  Headless Setup
                </button>
              ) : null}
              {device.alreadyInFleet ? null : (
                <button className="btn btn-accent" onClick={() => onAdd(device)}>
                  Add as LAN Host
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
