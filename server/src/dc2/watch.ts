export const AGENT_SERVICE_NAME = "DHDConnectivityAgent";
export const AGENT_DISPLAY_NAME = "DHD Connectivity Agent";
export const LAB_HOST_KEY_PINS = [
  "SHA256:R7NVDCKGmr3pBspbzfL2jCpAFGV1iCLCC5HGFxA/7BE",
  "SHA256:ddsF1OcRHzhtMRlin8TDAhZM/lITTLFL0l+eHgMUp1Q",
] as const;

export function backoffMs(failures: number, random = Math.random): number {
  const base = 5000;
  const max = 600_000;
  const n = Math.max(1, failures);
  const exp = Math.min(max, base * 2 ** (n - 1));
  const jitter = exp * 0.2;
  const delta = (random() * 2 - 1) * jitter;
  return Math.round(Math.min(max, Math.max(base / 2, exp + delta)));
}

export function sshDestination(user: string, host: string): string {
  const clean = host.trim().replace(/^\[/, "").replace(/\]$/, "");
  if (clean.includes(":")) return `${user}@[${clean}]`;
  return `${user}@${clean}`;
}

export function sshReverseArgs(opts: {
  keyPath: string;
  knownHostsPath: string;
  labIpv6Host: string;
  labIpv6Port: number;
  sshUser: string;
  reverseSshPort: number;
  hostSshPort: number;
}): string[] {
  return [
    "-N",
    "-R",
    `127.0.0.1:${opts.reverseSshPort}:127.0.0.1:${opts.hostSshPort}`,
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
    "-o",
    "AddressFamily=inet6",
    "-p",
    String(opts.labIpv6Port),
    sshDestination(opts.sshUser, opts.labIpv6Host),
  ];
}

export function knownHostsLine(labIpv6Host: string, labIpv6Port: number, labHostKey: string): string {
  const key = labHostKey.trim().split(/\s+/).slice(0, 2).join(" ");
  const host = labIpv6Host.trim().replace(/^\[/, "").replace(/\]$/, "");
  return `[${host}]:${labIpv6Port} ${key}`;
}

export function knownHostsFile(labIpv6Host: string, labIpv6Port: number, labHostKeys: string[], extraHosts: Array<{ host: string; port: number }> = []): string {
  const targets = [{ host: labIpv6Host, port: labIpv6Port }, ...extraHosts];
  const lines = targets.flatMap((target) =>
    labHostKeys
      .map((key) => key.trim())
      .filter(Boolean)
      .map((key) => knownHostsLine(target.host, target.port, key)),
  );
  return `${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

export function sshReverseArgsV4(opts: {
  keyPath: string;
  knownHostsPath: string;
  labDdnsHost: string;
  labDdnsPort: number;
  sshUser: string;
  reverseSshPort: number;
  hostSshPort: number;
}): string[] {
  return [
    "-N",
    "-R",
    `127.0.0.1:${opts.reverseSshPort}:127.0.0.1:${opts.hostSshPort}`,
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
    "-o",
    "AddressFamily=inet",
    "-p",
    String(opts.labDdnsPort),
    sshDestination(opts.sshUser, opts.labDdnsHost),
  ];
}
