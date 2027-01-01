export const DC2_DEBOUNCE = 2;
export const DC2_TASK_NAME = "DarkHelpDesk Companion (DC2)";

export interface Dc2WatchState {
  consecutiveUp: number;
  consecutiveDown: number;
  tunnelWanted: boolean;
  failCount: number;
  nextRetryAt: number;
}

export interface Dc2WatchDecision {
  meshUp: boolean;
  wantTunnel: boolean;
  tearDownTunnel: boolean;
  consecutiveUp: number;
  consecutiveDown: number;
  reason: string;
}

export function emptyWatchState(): Dc2WatchState {
  return {
    consecutiveUp: 0,
    consecutiveDown: 0,
    tunnelWanted: false,
    failCount: 0,
    nextRetryAt: 0,
  };
}

/** Mesh must miss twice before the reverse tunnel starts, and recover twice before it is dropped. */
export function stepWatch(state: Dc2WatchState, meshUp: boolean): { state: Dc2WatchState; decision: Dc2WatchDecision } {
  const next: Dc2WatchState = { ...state };
  if (meshUp) {
    next.consecutiveUp += 1;
    next.consecutiveDown = 0;
  } else {
    next.consecutiveDown += 1;
    next.consecutiveUp = 0;
  }

  const decision: Dc2WatchDecision = {
    meshUp,
    wantTunnel: next.tunnelWanted,
    tearDownTunnel: false,
    consecutiveUp: next.consecutiveUp,
    consecutiveDown: next.consecutiveDown,
    reason: "",
  };

  if (!meshUp && next.consecutiveDown >= DC2_DEBOUNCE) {
    next.tunnelWanted = true;
    decision.wantTunnel = true;
    decision.reason = "mesh down after debounce; establish DDNS reverse tunnel";
    return { state: next, decision };
  }
  if (meshUp && next.consecutiveUp >= DC2_DEBOUNCE && next.tunnelWanted) {
    next.tunnelWanted = false;
    decision.wantTunnel = false;
    decision.tearDownTunnel = true;
    decision.reason = "mesh recovered after debounce; drop DDNS reverse tunnel";
    return { state: next, decision };
  }

  decision.wantTunnel = next.tunnelWanted;
  if (next.tunnelWanted) decision.reason = "holding DDNS reverse tunnel until mesh recovery is confirmed";
  else if (meshUp) decision.reason = "mesh reachable; no tunnel";
  else decision.reason = "mesh miss; waiting for debounce before opening tunnel";
  return { state: next, decision };
}

export function backoffMs(failures: number, random = Math.random): number {
  const base = 5000;
  const max = 600_000;
  const n = Math.max(1, failures);
  const exp = Math.min(max, base * 2 ** (n - 1));
  const jitter = exp * 0.2;
  const delta = (random() * 2 - 1) * jitter;
  return Math.round(Math.min(max, Math.max(base / 2, exp + delta)));
}

export function sshReverseArgs(opts: {
  keyPath: string;
  knownHostsPath: string;
  ddnsHost: string;
  ddnsPort: number;
  sshUser: string;
  reverseSshPort: number;
  friendSshPort: number;
}): string[] {
  return [
    "-N",
    "-R",
    `127.0.0.1:${opts.reverseSshPort}:127.0.0.1:${opts.friendSshPort}`,
    "-i",
    opts.keyPath,
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "BatchMode=yes",
    "-o",
    "PasswordAuthentication=no",
    "-o",
    "KbdInteractiveAuthentication=no",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `UserKnownHostsFile=${opts.knownHostsPath}`,
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "ExitOnForwardFailure=yes",
    "-p",
    String(opts.ddnsPort),
    `${opts.sshUser}@${opts.ddnsHost}`,
  ];
}

export function knownHostsLine(ddnsHost: string, ddnsPort: number, labHostKey: string): string {
  const key = labHostKey.trim().split(/\s+/).slice(0, 2).join(" ");
  return `[${ddnsHost}]:${ddnsPort} ${key}`;
}
