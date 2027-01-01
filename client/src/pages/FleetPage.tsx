import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, archiveRawUrl, downloadPost, openEventSource } from "../api";
import { ActionDrawer } from "../components/ActionDrawer";
import { useConfirm } from "../components/ConfirmDialog";
import { HostForm } from "../components/HostForm";
import { useHosts } from "../components/HostContext";
import { Lightbox } from "../components/Lightbox";
import { LogView } from "../components/LogView";
import { ProgressBanner } from "../components/ProgressBanner";
import { FIXES_STAGES, LAN_SCAN_STAGES, SCREENSHOT_STAGES, StageLoader } from "../components/StageLoader";
import { LanDiscoveryPanel } from "../components/LanDiscoveryPanel";
import { LanExpiryBadge } from "../components/LanExpiryBadge";
import { RevokeSupportModal } from "../components/RevokeSupportModal";
import { useLanFleet } from "../components/useLanFleet";
import { useRelay } from "../components/RelayContext";
import { useSilent } from "../components/SilentContext";
import { useToolsDock } from "../components/ToolsDockContext";
import { withHostParam } from "../hostQuery";
import { screenshotCacheUrl } from "../monitorLayout";
import { SnapshotCapturePanel } from "../components/SnapshotCapturePanel";
import { clearRemoteVncCache, clearRemoteWebrtcCache } from "../remoteCache";
import { formatLastCheck, formatLastSeen, formatLockPill } from "../fleetFormat";
import { hostToInput, type CachedCapture, type DeviceIdentity, type FriendHost, type HostInput, type JobRecord, type MonitorLayout, type ZeroTierMember } from "../types";

export function FleetPage() {
  const { hosts, visibleHosts, selected, setHost, reloadHosts } = useHosts();
  const { confirm } = useConfirm();
  const { relayEnabled } = useRelay();
  const { silentMode } = useSilent();
  const { openDock } = useToolsDock();
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<FriendHost | "new" | null>(null);
  const [addPcOpen, setAddPcOpen] = useState(false);
  const [actionHost, setActionHost] = useState<FriendHost | null>(null);
  const [scanHost, setScanHost] = useState<FriendHost | null>(null);
  const [scanLines, setScanLines] = useState<string[]>([]);
  const [scanRunning, setScanRunning] = useState(false);
  const [shotHost, setShotHost] = useState<FriendHost | null>(null);
  const [shots, setShots] = useState<string[]>([]);
  const [shotStatus, setShotStatus] = useState("");
  const [shotRunning, setShotRunning] = useState(false);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [members, setMembers] = useState<ZeroTierMember[] | null>(null);
  const [membersMessage, setMembersMessage] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [compareHost, setCompareHost] = useState<FriendHost | null>(null);
  const [compareCache, setCompareCache] = useState<{ latest: CachedCapture | null; previous: CachedCapture | null } | null>(null);
  const [shotMeta, setShotMeta] = useState<MonitorLayout[]>([]);
  const [naOpen, setNaOpen] = useState(false);
  const [devices, setDevices] = useState<Record<string, DeviceIdentity>>({});
  const scanSource = useRef<EventSource | null>(null);
  const lan = useLanFleet(hosts, reloadHosts);

  useEffect(() => {
    return () => {
      scanSource.current?.close();
    };
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const hiddenHosts = useMemo(() => hosts.filter((host) => host.hidden), [hosts]);
  const onlineCount = useMemo(() => visibleHosts.filter((host) => host.status?.online).length, [visibleHosts]);
  const onlineHostIds = useMemo(
    () => visibleHosts.filter((host) => host.status?.online).map((host) => host.id).join(","),
    [visibleHosts],
  );
  const active = selected ?? visibleHosts[0];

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

  const startScan = async (host: FriendHost) => {
    setScanHost(host);
    setScanLines([]);
    setScanRunning(true);
    const data = await api<{ job: JobRecord }>(`/api/hosts/${host.id}/scan`, { method: "POST" });
    scanSource.current?.close();
    const source = openEventSource(
      `/api/jobs/${data.job.id}/stream`,
      (line) => {
        setScanLines((prev) => [...prev.slice(-1999), line]);
      },
      (job) => {
        const record = job as JobRecord;
        if (record.state !== "running") {
          setScanRunning(false);
          source.close();
        }
      },
    );
    scanSource.current = source;
  };

  const startShots = async (host: FriendHost) => {
    setShotHost(host);
    setShots([]);
    setShotMeta([]);
    setShotRunning(true);
    setShotStatus("Capturing displays...");
    try {
      const data = await api<{ job: JobRecord }>(`/api/hosts/${host.id}/screenshot`, {
        method: "POST",
        body: JSON.stringify({ relay: relayEnabled, jpeg: relayEnabled }),
      });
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
        const monitors = (current.job.result?.monitors as MonitorLayout[] | undefined) ?? [];
        setShotMeta(monitors);
        setShotStatus(`Captured ${current.job.screenshots.length} monitor(s)`);
      };
      void poll();
    } catch (err) {
      setShotRunning(false);
      setShotStatus(err instanceof Error ? err.message : String(err));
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

  const addMember = async (member: ZeroTierMember) => {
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

  return (
    <div>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Fleet Overview</h1>
          <p className="text-sm text-[var(--muted)]">
            {onlineCount}/{visibleHosts.length} online
          </p>
        </div>
        <div className="flex min-w-0 max-w-full flex-wrap justify-end gap-2">
          <button className="btn" onClick={() => void refresh()} disabled={refreshing}>
            {refreshing ? "Refreshing..." : "Refresh Status"}
          </button>
          <button className="btn" onClick={() => void lan.scanLan()} disabled={lan.scanning}>
            {lan.scanning ? "Scanning..." : "Scan LAN"}
          </button>
          <button className="btn" onClick={() => void discover()} disabled={discovering}>
            {discovering ? "Discovering..." : "Sync / Discover from ZeroTier"}
          </button>
          <button className="btn btn-accent" onClick={() => setAddPcOpen(true)}>
            Add PC
          </button>
        </div>
      </div>
      <ProgressBanner active={refreshing} label="Probing SSH reachability for every PC" />
      <ProgressBanner active={discovering} label="Fetching authorized ZeroTier members" />
      <StageLoader active={lan.scanning} stages={LAN_SCAN_STAGES} detail="Scanning the local subnet" />
      {error ? <p className="mb-3 text-sm text-[var(--danger)]">{error}</p> : null}
      {lan.error ? <p className="mb-3 text-sm text-[var(--danger)]">{lan.error}</p> : null}

      {active ? (
        <div className="panel mb-4 p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs uppercase tracking-[0.16em] text-[var(--muted)]">Selected PC Action Bar</div>
              <div className="text-lg font-semibold">
                {active.name} · {active.hostname}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              className="btn"
              onClick={() => {
                void confirm({
                  title: `Finish onboarding on ${active.name}?`,
                  message:
                    "This uses the existing link to install Tailscale and ZeroTier on the selected PC. Mesh is not restarted automatically.",
                  target: `${active.name} · ${active.hostname}`,
                  confirmLabel: "Finish onboarding",
                }).then((ok) => {
                  if (ok) {
                    void api<{ ok: boolean; skipped?: string[] }>(`/api/hosts/${active.id}/connectivity/finish-onboarding`, { method: "POST" })
                      .then((data) => {
                        setError(data.skipped?.length ? data.skipped.join(" ") : null);
                        void reloadHosts();
                      })
                      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
                  }
                });
              }}
            >
              Finish onboarding (add mesh leg)
            </button>
            <button
              className="btn"
              onClick={() => {
                void confirm({
                  title: `Reconnect mesh on ${active.name}?`,
                  message:
                    "This tells the DHD Connectivity Agent to restart ZeroTier One and/or Tailscale on the selected PC, then report back. Mesh is never restarted automatically.",
                  target: `${active.name} · ${active.hostname}`,
                  confirmLabel: "Reconnect mesh",
                }).then((ok) => {
                  if (ok) {
                    void api<{ ok: boolean; result: { ok: boolean; restarted?: string[]; error?: string } }>(
                      `/api/hosts/${active.id}/connectivity/reconnect-mesh`,
                      { method: "POST" },
                    )
                      .then((data) => {
                        setError(data.result.ok ? null : data.result.error || "Mesh reconnect failed");
                      })
                      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
                  }
                });
              }}
            >
              Reconnect mesh
            </button>
            <button
              className="btn"
              onClick={() => {
                void confirm({
                  title: `Uninstall DHD Connectivity Agent from ${active.name}?`,
                  message:
                    "This downloads the uninstaller and, if the PC is reachable, asks Lab to stop and delete the service remotely. Run Uninstall-DHD-Connectivity-Agent.bat on the PC if the remote uninstall cannot finish.",
                  target: `${active.name} · ${active.hostname}`,
                  confirmLabel: "Uninstall agent",
                }).then((ok) => {
                  if (ok) {
                    void api(`/api/hosts/${active.id}/connectivity/uninstall`, { method: "POST" }).catch(() => undefined);
                    void downloadPost(`/api/hosts/${active.id}/dc2/uninstaller`, `DHD-Connectivity-Agent-Uninstall-${active.hostname}.zip`).catch(
                      (err) => setError(err instanceof Error ? err.message : String(err)),
                    );
                  }
                });
              }}
            >
              Uninstall DHD Connectivity Agent
            </button>
            <button className="btn btn-accent" onClick={() => void startScan(active)}>
              Silent Scan
            </button>
            <button className="btn btn-fix" onClick={() => setActionHost(active)}>
              {silentMode ? "Silent Fix" : "Visible Fix"}
            </button>
            <button className="btn" onClick={() => void startShots(active)}>
              Grab Screenshot
            </button>
            <button
              className="btn"
              onClick={() => {
                void api<{ latest: CachedCapture | null; previous: CachedCapture | null }>(`/api/hosts/${active.id}/screenshots/cache`).then((data) => {
                  setCompareHost(active);
                  setCompareCache(data);
                });
              }}
            >
              Last Capture / Compare
            </button>
            <button
              className="btn"
              onClick={() => {
                setHost(active.id);
                openDock("console");
              }}
            >
              Console
            </button>
            <Link className="btn" to={withHostParam("/desktop", active.id)}>
              Remote Desktop
            </Link>
            <Link className="btn" to={withHostParam("/files", active.id)}>
              Files
            </Link>
            <Link className="btn" to={withHostParam("/processes", active.id)}>
              Processes
            </Link>
            <Link className="btn" to={withHostParam("/network", active.id, { run: "1" })}>
              Network
            </Link>
            <Link className="btn" to={withHostParam("/tunnel", active.id)}>
              LAN Tunnel
            </Link>
            <button
              className="btn"
              onClick={() => {
                void confirm({
                  title: "Clear WebRTC cache?",
                  message: "This deletes the dormant streamer binary in %TEMP%\\DarkHelpDesk-WebRTC on this PC. The next Connect will re-upload it.",
                  target: `${active.name} (${active.hostname})`,
                  confirmLabel: "Clear WebRTC Cache",
                }).then((ok) => {
                  if (ok) void clearRemoteWebrtcCache(active.id);
                });
              }}
            >
              Clear WebRTC Cache
            </button>
            <button
              className="btn"
              onClick={() => {
                void confirm({
                  title: "Clear VNC cache?",
                  message: "This deletes the dormant TightVNC binaries in %TEMP%\\DarkHelpDesk-VNC on this PC. The next Connect will re-upload them.",
                  target: `${active.name} (${active.hostname})`,
                  confirmLabel: "Clear VNC Cache",
                }).then((ok) => {
                  if (ok) void clearRemoteVncCache(active.id);
                });
              }}
            >
              Clear VNC Cache
            </button>
          </div>
        </div>
      ) : null}

      {active ? <SnapshotCapturePanel key={active.id} hostId={active.id} hostName={active.name} /> : null}

      {visibleHosts.length === 0 ? (
        <div className="panel p-8 text-center text-[var(--muted)]">
          {hosts.length === 0 ? "No PCs yet. Add one to start probing SSH reachability." : "All PCs are hidden. Expand N/A to unhide one."}
        </div>
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {visibleHosts.map((host) => {
            const selectedCard = active?.id === host.id;
            return (
              <article
                key={host.id}
                className={`panel cursor-pointer p-4 ${selectedCard ? "ring-2 ring-[var(--accent)]" : ""}`}
                onClick={() => setHost(host.id)}
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-semibold">{host.name}</h2>
                    <div className="mono text-sm text-[var(--muted)]">
                      {host.hostname} · {host.zerotierIp}:{host.sshPort}
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-1">
                    <span className={`badge ${host.status?.online ? "badge-online" : "badge-offline"}`}>
                      {host.status?.online ? `Online${host.status.latencyMs != null ? ` · ${Math.round(host.status.latencyMs)} ms` : ""}` : "Offline"}
                    </span>
                    {host.status?.activeRouteLabel ? <span className="badge">via {host.status.activeRouteLabel}</span> : null}
                    {host.status?.leakWarning ? (
                      <span className="badge" title={`DarkHelpDesk still owns ${host.status.leakWarning.owned} Session-0 process(es)`}>
                        Process leak
                      </span>
                    ) : null}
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
                    {host.dc2?.mesh === "up" ? <span className="badge">Mesh up</span> : null}
                    {host.dc2?.mesh === "down" ? <span className="badge">Mesh down</span> : null}
                    {host.dc2?.legs?.lan ? <span className="badge">LAN up</span> : null}
                    {host.dc2?.legs?.tailscale ? <span className="badge">Tailscale up</span> : null}
                    {host.dc2?.legs?.zerotier ? <span className="badge">ZeroTier up</span> : null}
                    {host.dc2?.ipv6Tunnel === "up" ? <span className="badge">IPv6 tunnel up</span> : null}
                    {host.dc2?.ipv6Tunnel === "down" ? <span className="badge">IPv6 tunnel down</span> : null}
                    {host.dc2?.ipv6Tunnel === "unavailable" ? <span className="badge">IPv6 unavailable</span> : null}
                    {host.dc2?.ipv4Tunnel === "up" ? <span className="badge">IPv4 tunnel up</span> : null}
                    {host.dc2?.ipv4Tunnel === "down" ? <span className="badge">IPv4 tunnel down</span> : null}
                    {host.dc2?.sessionPath === "mesh" ? <span className="badge">Session: mesh</span> : null}
                    {host.dc2?.sessionPath === "ipv6" ? <span className="badge">Session: IPv6</span> : null}
                    {host.dc2?.sessionPath === "ipv4" ? <span className="badge">Session: IPv4</span> : null}
                    {host.dc2?.provisioned ? <span className="badge">Agent ready</span> : null}
                    {host.dc2?.zerotierPending ? <span className="badge">ZeroTier pending approval</span> : null}
                    {devices[host.id]?.lidClosed === true ? <span className="badge">Lid Closed</span> : null}
                    {devices[host.id]?.displayOff === true && devices[host.id]?.lidClosed !== true ? <span className="badge">Display Off</span> : null}
                  </div>
                </div>
                <div className="mt-3 grid gap-1 text-sm text-[var(--muted)]">
                  <div>SSH user: {host.sshUsername}</div>
                  <div title={formatLastSeen(host, host.status, now).title}>Last seen: {formatLastSeen(host, host.status, now).text}</div>
                  <div title={formatLastCheck(host.status?.lastChecked, now).title}>Last check: {formatLastCheck(host.status?.lastChecked, now).text}</div>
                  {host.notes ? <div>Notes: {host.notes}</div> : null}
                </div>
                <div className="mt-4 flex flex-wrap gap-2" onClick={(e) => e.stopPropagation()}>
                  <button
                    className="btn"
                    onClick={() => {
                      void confirm({
                        title: `Reconnect mesh on ${host.name}?`,
                        message:
                          "This tells the DHD Connectivity Agent to restart ZeroTier One and/or Tailscale on this PC, then report back. Mesh is never restarted automatically.",
                        target: `${host.name} · ${host.hostname}`,
                        confirmLabel: "Reconnect mesh",
                      }).then((ok) => {
                        if (ok) {
                          void api<{ ok: boolean; result: { ok: boolean; error?: string } }>(`/api/hosts/${host.id}/connectivity/reconnect-mesh`, {
                            method: "POST",
                          })
                            .then((data) => {
                              setError(data.result.ok ? null : data.result.error || "Mesh reconnect failed");
                            })
                            .catch((err) => setError(err instanceof Error ? err.message : String(err)));
                        }
                      });
                    }}
                  >
                    Reconnect mesh
                  </button>
                  <button
                    className="btn"
                    onClick={() => {
                      void api(`/api/hosts/${host.id}/connectivity/uninstall`, { method: "POST" }).catch(() => undefined);
                      void downloadPost(`/api/hosts/${host.id}/dc2/uninstaller`, `DHD-Connectivity-Agent-Uninstall-${host.hostname}.zip`).catch(
                        (err) => setError(err instanceof Error ? err.message : String(err)),
                      );
                    }}
                  >
                    Uninstall DHD Connectivity Agent
                  </button>
                  <button className="btn" onClick={() => setEditing(host)}>
                    Edit
                  </button>
                  <button className="btn" onClick={() => void setHidden(host, true)}>
                    Hide
                  </button>
                  <button className="btn btn-danger" onClick={() => void removeHost(host)}>
                    Remove
                  </button>
                  <button className="btn btn-danger" onClick={() => lan.setRevokeHost(host)}>
                    Revoke / Uninstall
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {hiddenHosts.length > 0 ? (
        <div className="panel mt-4 p-4">
          <button className="flex w-full items-center justify-between text-left" onClick={() => setNaOpen((prev) => !prev)}>
            <span className="font-semibold">N/A</span>
            <span className="text-sm text-[var(--muted)]">
              {hiddenHosts.length} hidden · {naOpen ? "Hide list" : "Show list"}
            </span>
          </button>
          {naOpen ? (
            <div className="mt-3 grid gap-3">
              {hiddenHosts.map((host) => (
                <div key={host.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--line)] px-3 py-2">
                  <div>
                    <div className="font-medium">{host.name}</div>
                    <div className="mono text-xs text-[var(--muted)]">
                      {host.hostname} · {host.zerotierIp}:{host.sshPort}
                    </div>
                  </div>
                  <button className="btn" onClick={() => void setHidden(host, false)}>
                    Unhide
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {members ? (
        <div className="panel mt-4 p-4">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-semibold">ZeroTier members</h2>
            <button
              className="btn"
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
                <div key={member.nodeId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--line)] px-3 py-2">
                  <div>
                    <div className="font-medium">{member.name}</div>
                    <div className="mono text-xs text-[var(--muted)]">
                      {member.zerotierIp} · {member.nodeId}
                    </div>
                  </div>
                  {member.alreadyAdded ? (
                    <span className="badge">Already in fleet</span>
                  ) : (
                    <button className="btn btn-accent" onClick={() => void addMember(member)}>
                      Add to Fleet
                    </button>
                  )}
                </div>
              ))}
          </div>
        </div>
      ) : null}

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

      {addPcOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="panel w-full max-w-md p-4">
            <h2 className="text-lg font-semibold">Add PC</h2>
            <p className="mt-2 text-sm text-[var(--muted)]">Copy to the PC, double-click, pick how it connects.</p>
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                className="btn btn-accent"
                onClick={() => {
                  void downloadPost("/api/connectivity/installer", "Install-DHD-Connectivity-Agent.bat").catch((err) =>
                    setError(err instanceof Error ? err.message : String(err)),
                  );
                }}
              >
                Download installer
              </button>
              <button className="btn" onClick={() => setAddPcOpen(false)}>
                Close
              </button>
            </div>
            <button
              className="mt-3 text-sm text-[var(--muted)] underline"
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
      {actionHost ? <ActionDrawer host={actionHost} onClose={() => setActionHost(null)} /> : null}

      {scanHost ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="panel flex h-[80vh] w-full max-w-4xl flex-col p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold">
                Silent scan · {scanHost.name} ({scanHost.hostname})
              </h2>
              <button className="btn" onClick={() => setScanHost(null)}>
                Close
              </button>
            </div>
            <StageLoader active={scanRunning} stages={FIXES_STAGES} detail={scanLines.at(-1) ?? "Connecting over SSH"} />
            <LogView lines={scanLines} className="min-h-0 flex-1" />
          </div>
        </div>
      ) : null}

      {shotHost ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="panel max-h-[85vh] w-full max-w-5xl overflow-auto p-4">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2 className="font-semibold">
                  Screenshots · {shotHost.name} ({shotHost.hostname})
                </h2>
                <p className="text-sm text-[var(--muted)]">{shotStatus}</p>
              </div>
              <button className="btn" onClick={() => setShotHost(null)}>
                Close
              </button>
            </div>
            <StageLoader active={shotRunning} stages={SCREENSHOT_STAGES} detail={shotStatus} />
            <div className="mb-3">
              <button
                className="btn"
                onClick={() => {
                  void api<{ latest: CachedCapture | null; previous: CachedCapture | null }>(`/api/hosts/${shotHost.id}/screenshots/cache`).then((data) => {
                    setCompareHost(shotHost);
                    setCompareCache(data);
                  });
                }}
              >
                Last Capture / Compare
              </button>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              {shots.map((rel) => {
                const file = rel.split("/").pop() ?? rel;
                const meta = shotMeta.find((item) => item.file === file);
                return (
                  <button key={rel} className="overflow-hidden rounded-lg border border-[var(--line)] text-left" onClick={() => setLightbox(archiveRawUrl(rel))}>
                    <img src={archiveRawUrl(rel)} alt={rel} className="w-full" />
                    <div className="flex flex-wrap gap-1 p-2 text-[11px]">
                      {meta ? <span className="badge">{meta.position}</span> : null}
                      {meta?.primary ? <span className="badge">Primary</span> : null}
                      {meta?.width ? (
                        <span className="badge">
                          {meta.width}×{meta.height}
                        </span>
                      ) : null}
                      {meta ? <span className="badge">{meta.name}</span> : <span className="badge">{file}</span>}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {compareHost && compareCache ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="panel max-h-[85vh] w-full max-w-6xl overflow-auto p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="font-semibold">
                Compare · {compareHost.name} ({compareHost.hostname})
              </h2>
              <button className="btn" onClick={() => setCompareHost(null)}>
                Close
              </button>
            </div>
            <div className="grid gap-4 md:grid-cols-2">
              {(["previous", "latest"] as const).map((slot) => {
                const capture = compareCache[slot];
                return (
                  <div key={slot}>
                    <div className="mb-2 text-sm font-medium">
                      {slot === "previous" ? "Previous capture" : "Latest capture"}
                      {capture?.capturedAt ? (
                        <time className="ml-2 font-normal text-[var(--muted)]" dateTime={capture.capturedAt}>
                          {new Date(capture.capturedAt).toLocaleString()}
                        </time>
                      ) : null}
                    </div>
                    {!capture ? <div className="text-sm text-[var(--muted)]">No {slot} capture cached yet.</div> : null}
                    <div className="grid gap-2">
                      {capture?.files.map((file) => (
                        <img key={file} src={screenshotCacheUrl(compareHost.id, slot, file, capture.capturedAt)} alt={`${slot} ${file}`} className="w-full rounded border border-[var(--line)]" />
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {lightbox ? <Lightbox src={lightbox} onClose={() => setLightbox(null)} /> : null}
      {lan.revokeHost ? (
        <RevokeSupportModal host={lan.revokeHost} onClose={() => lan.setRevokeHost(null)} onDone={reloadHosts} />
      ) : null}
    </div>
  );
}
