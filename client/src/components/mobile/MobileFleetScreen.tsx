import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, downloadPost } from "../../api";
import { formatLastCheck, formatLastSeen, formatLockPill } from "../../fleetFormat";
import { mobileDrillHref } from "../../mobileShell";
import type { DeviceIdentity, FriendHost, HostInput, ZeroTierMember } from "../../types";
import { hostToInput } from "../../types";
import { useConfirm } from "../ConfirmDialog";
import { HostForm } from "../HostForm";
import { useHosts } from "../HostContext";
import { LAN_SCAN_STAGES, StageLoader } from "../StageLoader";
import { LanDiscoveryPanel } from "../LanDiscoveryPanel";
import { LanExpiryBadge } from "../LanExpiryBadge";
import { ProgressBanner } from "../ProgressBanner";
import { RevokeSupportModal } from "../RevokeSupportModal";
import { useLanFleet } from "../useLanFleet";

export function MobileFleetScreen({
  authEnabled,
  onLogout,
}: {
  authEnabled: boolean;
  onLogout: () => void;
}) {
  const { hosts, visibleHosts, setHost, reloadHosts } = useHosts();
  const { confirm } = useConfirm();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<FriendHost | "new" | null>(null);
  const [addPcOpen, setAddPcOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [members, setMembers] = useState<ZeroTierMember[] | null>(null);
  const [membersMessage, setMembersMessage] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [devices, setDevices] = useState<Record<string, DeviceIdentity>>({});
  const [menuHostId, setMenuHostId] = useState<string | null>(null);
  const [naOpen, setNaOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const lan = useLanFleet(hosts, reloadHosts);

  const hiddenHosts = useMemo(() => hosts.filter((host) => host.hidden), [hosts]);
  const onlineCount = useMemo(() => visibleHosts.filter((host) => host.status?.online).length, [visibleHosts]);
  const onlineHostIds = useMemo(
    () => visibleHosts.filter((host) => host.status?.online).map((host) => host.id).join(","),
    [visibleHosts],
  );

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      for (const id of onlineHostIds.split(",").filter(Boolean)) {
        void api<{ device: DeviceIdentity }>(`/api/hosts/${id}/device`)
          .then((data) => {
            if (!cancelled) setDevices((prev) => ({ ...prev, [id]: data.device }));
          })
          .catch(() => undefined);
      }
    };
    load();
    const timer = window.setInterval(load, 120_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [onlineHostIds]);

  const saveHost = async (input: HostInput) => {
    if (editing && editing !== "new" && editing.id) {
      await api(`/api/hosts/${editing.id}`, { method: "PUT", body: JSON.stringify(input) });
    } else {
      await api("/api/hosts", { method: "POST", body: JSON.stringify(input) });
    }
    setEditing(null);
    await reloadHosts();
  };

  const setHidden = async (host: FriendHost, hidden: boolean) => {
    await api(`/api/hosts/${host.id}`, { method: "PUT", body: JSON.stringify({ ...hostToInput(host), hidden }) });
    await reloadHosts();
  };

  const removeHost = async (host: FriendHost) => {
    const ok = await confirm({
      title: `Remove ${host.name} from the fleet?`,
      message: "This deletes the saved PC from DarkHelpDesk. The remote machine is not changed.",
      target: `${host.name} · ${host.hostname} · ${host.zerotierIp}`,
      confirmLabel: "Remove PC",
    });
    if (!ok) return;
    await api(`/api/hosts/${host.id}`, { method: "DELETE" });
    await reloadHosts();
  };

  const refresh = async () => {
    setRefreshing(true);
    try {
      await api("/api/hosts/probe-all", { method: "POST" });
      await reloadHosts();
    } finally {
      setRefreshing(false);
    }
  };

  const discover = async () => {
    setDiscovering(true);
    setError(null);
    setMembersMessage(null);
    try {
      const data = await api<{ configured?: boolean; members: ZeroTierMember[]; message?: string }>("/api/zerotier/members");
      setMembers(data.members);
      if (data.configured === false) {
        setMembersMessage(data.message || "Add your ZeroTier API token and Network ID in Settings to sync members.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDiscovering(false);
    }
  };

  const addMember = (member: ZeroTierMember) => {
    if (!member.zerotierIp) return;
    const hostname = member.name.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 63) || "fleet-pc";
    setEditing({
      id: "",
      name: member.name,
      hostname,
      zerotierIp: member.zerotierIp,
      sshUsername: "",
      sshPort: 22,
      sshKeyPath: hosts[0]?.sshKeyPath ?? "",
      notes: `Discovered from ZeroTier node ${member.nodeId}`,
      routes: { lab: { host: member.zerotierIp, port: 22 }, grokbot: null },
      routeOverride: "inherit",
      primaryRoute: "lab",
      autoFailover: true,
    });
  };

  const openHost = (host: FriendHost) => {
    setHost(host.id);
    navigate(mobileDrillHref(host.id));
  };

  return (
    <div className="mobile-shell">
      <header className="mobile-topbar">
        <div className="min-w-0">
          <div className="truncate text-base font-semibold leading-tight">DarkHelpDesk</div>
          <div className="truncate text-[11px] text-[var(--muted)]">
            {onlineCount}/{visibleHosts.length} online
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button className="mobile-icon-btn" onClick={() => void refresh()} disabled={refreshing} aria-label="Refresh">
            {refreshing ? "…" : "↻"}
          </button>
          <button className="mobile-icon-btn" onClick={() => void discover()} disabled={discovering} aria-label="Sync ZeroTier">
            ZT
          </button>
          <button className="mobile-icon-btn mobile-icon-btn-accent" onClick={() => setAddPcOpen(true)} aria-label="Add PC">
            +
          </button>
          <button className="mobile-icon-btn" onClick={() => setToolsOpen((open) => !open)} aria-label="Settings">
            ⚙
          </button>
        </div>
      </header>
      <main className="mobile-main">
        <div className="mb-3 flex flex-wrap gap-2">
          <button className="btn text-xs" onClick={() => void lan.scanLan()} disabled={lan.scanning}>
            {lan.scanning ? "Scanning..." : "Scan LAN"}
          </button>
        </div>
        <ProgressBanner active={refreshing} label="Probing SSH reachability for every PC" />
        <ProgressBanner active={discovering} label="Fetching authorized ZeroTier members" />
        <StageLoader active={lan.scanning} stages={LAN_SCAN_STAGES} detail="Scanning the local subnet" compact />
        {error ? <p className="mb-3 text-sm text-[var(--danger)]">{error}</p> : null}
        {lan.error ? <p className="mb-3 text-sm text-[var(--danger)]">{lan.error}</p> : null}
        {lan.devices ? (
          <LanDiscoveryPanel
            devices={lan.devices}
            timedOut={lan.timedOut}
            sshUser={lan.sshUser}
            onSshUser={lan.setSshUser}
            onAdd={(device) => void lan.addLanHost(device)}
            onClose={lan.closeDevices}
          />
        ) : null}

        {visibleHosts.length === 0 ? (
          <div className="panel p-6 text-center text-[var(--muted)]">
            {hosts.length === 0 ? "No PCs yet. Add one to start probing SSH reachability." : "All PCs are hidden. Expand N/A to unhide one."}
          </div>
        ) : (
          <div className="grid gap-3">
            {visibleHosts.map((host) => (
              <article key={host.id} className="panel mobile-pc-card" onClick={() => openHost(host)}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="truncate text-base font-semibold">{host.name}</h2>
                    <div className="mono truncate text-xs text-[var(--muted)]">
                      {host.hostname} · {host.zerotierIp}
                    </div>
                    <div className="truncate text-[11px] text-[var(--muted)]" title={formatLastSeen(host, host.status, now).title}>
                      Last seen: {formatLastSeen(host, host.status, now).text}
                    </div>
                    <div className="truncate text-[11px] text-[var(--muted)]" title={formatLastCheck(host.status?.lastChecked, now).title}>
                      Last check: {formatLastCheck(host.status?.lastChecked, now).text}
                    </div>
                  </div>
                  <div className="flex items-start gap-2">
                    <div className="flex flex-col items-end gap-1">
                      <span className={`badge ${host.status?.online ? "badge-online" : "badge-offline"}`}>
                        {host.status?.online ? `Online${host.status.latencyMs != null ? ` · ${Math.round(host.status.latencyMs)} ms` : ""}` : "Offline"}
                      </span>
                      {host.status?.activeRouteLabel ? <span className="badge">via {host.status.activeRouteLabel}</span> : <span className="badge">via Direct</span>}
                      {host.status?.leakWarning ? <span className="badge">Process leak</span> : null}
                      <LanExpiryBadge host={host} />
                      {(() => {
                        const locked = host.status?.locked ?? devices[host.id]?.locked;
                        const pill = formatLockPill(locked, host.status?.lockStateChangedAt, now);
                        return pill ? (
                          <span className="badge" title={pill.title}>
                            {pill.label}
                          </span>
                        ) : null;
                      })()}
                      {devices[host.id]?.lidClosed === true ? <span className="badge">Lid Closed</span> : null}
                      {devices[host.id]?.displayOff === true && devices[host.id]?.lidClosed !== true ? <span className="badge">Display Off</span> : null}
                      {host.dc2?.zerotierPending ? <span className="badge">ZeroTier pending approval</span> : null}
                    </div>
                    <span className="mobile-chevron" aria-hidden="true">
                      ›
                    </span>
                  </div>
                </div>
                <div className="mt-2 flex justify-end" onClick={(event) => event.stopPropagation()}>
                  <button
                    className="btn px-2 py-1 text-xs"
                    aria-label={`More actions for ${host.name}`}
                    onClick={() => setMenuHostId((current) => (current === host.id ? null : host.id))}
                  >
                    ⋯
                  </button>
                </div>
                {menuHostId === host.id ? (
                  <div className="mt-2 flex flex-wrap gap-2" onClick={(event) => event.stopPropagation()}>
                    <button
                      className="btn text-xs"
                      onClick={() => {
                        void api<{ ok: boolean; skipped?: string[] }>(`/api/hosts/${host.id}/connectivity/finish-onboarding`, { method: "POST" })
                          .then((data) => {
                            setError(data.skipped?.length ? data.skipped.join(" ") : null);
                            void reloadHosts();
                          })
                          .catch((err) => setError(err instanceof Error ? err.message : String(err)));
                      }}
                    >
                      Finish onboarding (add mesh leg)
                    </button>
                    <button className="btn text-xs" onClick={() => setEditing(host)}>
                      Edit
                    </button>
                    <button className="btn text-xs" onClick={() => void setHidden(host, true)}>
                      Hide
                    </button>
                    <button className="btn btn-danger text-xs" onClick={() => void removeHost(host)}>
                      Remove
                    </button>
                    <button className="btn btn-danger text-xs" onClick={() => lan.setRevokeHost(host)}>
                      Revoke / Uninstall
                    </button>
                  </div>
                ) : null}
              </article>
            ))}
          </div>
        )}

        {hiddenHosts.length > 0 ? (
          <div className="panel mt-4 p-3">
            <button className="flex w-full items-center justify-between text-left" onClick={() => setNaOpen((prev) => !prev)}>
              <span className="font-semibold">N/A</span>
              <span className="text-sm text-[var(--muted)]">
                {hiddenHosts.length} hidden · {naOpen ? "Hide list" : "Show list"}
              </span>
            </button>
            {naOpen ? (
              <div className="mt-3 grid gap-2">
                {hiddenHosts.map((host) => (
                  <div key={host.id} className="flex items-center justify-between gap-2 rounded-lg border border-[var(--line)] px-3 py-2">
                    <div className="min-w-0">
                      <div className="truncate font-medium">{host.name}</div>
                      <div className="mono truncate text-xs text-[var(--muted)]">
                        {host.hostname} · {host.zerotierIp}
                      </div>
                    </div>
                    <button className="btn text-xs" onClick={() => void setHidden(host, false)}>
                      Unhide
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

      </main>

      {members ? (
        <div className="mobile-sheet" onClick={() => setMembers(null)}>
          <div className="mobile-sheet-card max-h-[80vh] overflow-auto" onClick={(event) => event.stopPropagation()}>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold">ZeroTier members</h2>
              <button
                className="btn text-xs"
                onClick={() => {
                  setMembers(null);
                  setMembersMessage(null);
                }}
              >
                Close
              </button>
            </div>
            <div className="space-y-2">
              {membersMessage ? <div className="text-sm text-[var(--muted)]">{membersMessage}</div> : null}
              {!membersMessage && members.filter((member) => member.zerotierIp).length === 0 ? (
                <div className="text-sm text-[var(--muted)]">No authorized 10.241.x.x members were returned.</div>
              ) : null}
              {members
                .filter((member) => member.zerotierIp)
                .map((member) => (
                  <div key={member.nodeId} className="flex items-center justify-between gap-2 rounded-lg border border-[var(--line)] px-3 py-2">
                    <div className="min-w-0">
                      <div className="truncate font-medium">{member.name}</div>
                      <div className="mono truncate text-xs text-[var(--muted)]">
                        {member.zerotierIp} · {member.nodeId}
                      </div>
                    </div>
                    {member.alreadyAdded ? (
                      <span className="badge">Already in fleet</span>
                    ) : (
                      <button className="btn btn-accent text-xs" onClick={() => addMember(member)}>
                        Add to Fleet
                      </button>
                    )}
                  </div>
                ))}
            </div>
          </div>
        </div>
      ) : null}

      {toolsOpen ? (
        <div className="mobile-sheet" onClick={() => setToolsOpen(false)}>
          <div className="mobile-sheet-card" onClick={(event) => event.stopPropagation()}>
            <div className="mb-3 font-semibold">Lab tools</div>
            <button
              className="btn mb-2 w-full"
              onClick={() => {
                setToolsOpen(false);
                navigate("/settings");
              }}
            >
              Settings
            </button>
            {authEnabled ? (
              <button className="btn w-full" onClick={onLogout}>
                Lock dashboard
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {lan.revokeHost ? (
        <RevokeSupportModal host={lan.revokeHost} onClose={() => lan.setRevokeHost(null)} onDone={reloadHosts} />
      ) : null}
      {addPcOpen ? (
        <div className="mobile-sheet" onClick={() => setAddPcOpen(false)}>
          <div className="mobile-sheet-card" onClick={(event) => event.stopPropagation()}>
            <div className="mb-2 font-semibold">Add PC</div>
            <p className="mb-3 text-sm text-[var(--muted)]">Copy to the PC, double-click, pick how it connects.</p>
            <button
              className="btn btn-accent mb-2 w-full"
              onClick={() => {
                void downloadPost("/api/connectivity/installer", "Install-DHD-Connectivity-Agent.bat").catch((err) =>
                  setError(err instanceof Error ? err.message : String(err)),
                );
              }}
            >
              Download installer
            </button>
            <button
              className="btn w-full"
              onClick={() => {
                setAddPcOpen(false);
                setEditing("new");
              }}
            >
              Add manually (advanced)
            </button>
          </div>
        </div>
      ) : null}
      {editing ? (
        <HostForm
          initial={editing === "new" || !editing.id ? (editing === "new" ? undefined : editing) : editing}
          onCancel={() => setEditing(null)}
          onSave={saveHost}
        />
      ) : null}
    </div>
  );
}
