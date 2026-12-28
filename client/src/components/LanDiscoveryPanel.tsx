import type { LanDevice } from "../lanHost";

export function LanDiscoveryPanel({
  devices,
  sshUser,
  onSshUser,
  onAdd,
  onHeadless,
  onClose,
}: {
  devices: LanDevice[];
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
      {devices.length === 0 ? <p className="text-sm text-[var(--muted)]">No LAN devices responded on this subnet.</p> : null}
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
