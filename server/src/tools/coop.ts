import {
  complementaryPortRanges,
  coopRuleName,
  COOP_RULE_PREFIX,
  PEER_BLOCK_RULE,
  protocolsOf,
  ZEROTIER_PEER_CIDR,
  type CoopSession,
  type ForwardProtocol,
} from "./schema.js";

export const COOP_INSPECT_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$rules = Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object {
  $_.DisplayName -eq '${PEER_BLOCK_RULE}' -or $_.DisplayName -like '${COOP_RULE_PREFIX}*' -or $_.DisplayName -like 'DarkHelpDesk-CoopBlock-*'
}
foreach ($rule in $rules) {
  $ports = ($rule | Get-NetFirewallPortFilter).LocalPort -join ','
  $proto = ($rule | Get-NetFirewallPortFilter).Protocol
  $addr = ($rule | Get-NetFirewallAddressFilter).RemoteAddress -join ','
  Write-Output ("RULE=" + $rule.DisplayName + "|" + $rule.Enabled + "|" + $rule.Direction + "|" + $rule.Action + "|" + $proto + "|" + $ports + "|" + $addr)
}
`.trim();

export function coopEnableScript(session: Pick<CoopSession, "id" | "port" | "protocol">, openPorts: Array<{ port: number; protocol: ForwardProtocol }>): string {
  const allow = protocolsOf(session.protocol)
    .map((proto) => {
      const name = coopRuleName(session.id, proto, session.port);
      return `
if (-not (Get-NetFirewallRule -DisplayName '${name}' -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -DisplayName '${name}' -Direction Inbound -Action Allow -Protocol ${proto} -LocalPort ${session.port} -RemoteAddress ${ZEROTIER_PEER_CIDR} -Profile Any -Description 'DarkHelpDesk temporary co-op port' | Out-Null
} else {
  Enable-NetFirewallRule -DisplayName '${name}'
}
`.trim();
    })
    .join("\n");
  return `
$ErrorActionPreference = 'Stop'
${allow}
${coopReconcileBlockScript(openPorts)}
Write-Output 'COOP_OK=1'
`.trim();
}

export function coopDisableScript(session: Pick<CoopSession, "id" | "port" | "protocol">, remaining: Array<{ port: number; protocol: ForwardProtocol }>): string {
  const names = protocolsOf(session.protocol).map((proto) => coopRuleName(session.id, proto, session.port));
  return `
$ErrorActionPreference = 'SilentlyContinue'
${names.map((name) => `Get-NetFirewallRule -DisplayName '${name}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`).join("\n")}
${coopReconcileBlockScript(remaining)}
Write-Output 'COOP_OK=1'
`.trim();
}

export function coopCloseAllScript(): string {
  return `
$ErrorActionPreference = 'SilentlyContinue'
Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '${COOP_RULE_PREFIX}*' -or $_.DisplayName -like 'DarkHelpDesk-CoopBlock-*' } | Remove-NetFirewallRule
$block = Get-NetFirewallRule -DisplayName '${PEER_BLOCK_RULE}' -ErrorAction SilentlyContinue
if ($block) { Enable-NetFirewallRule -DisplayName '${PEER_BLOCK_RULE}' }
Write-Output 'COOP_OK=1'
`.trim();
}

export function coopReconcileBlockScript(open: Array<{ port: number; protocol: ForwardProtocol }>): string {
  const tcpPorts = uniquePorts(open, "TCP");
  const udpPorts = uniquePorts(open, "UDP");
  if (tcpPorts.length === 0 && udpPorts.length === 0) {
    return `
Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'DarkHelpDesk-CoopBlock-*' } | Remove-NetFirewallRule
$block = Get-NetFirewallRule -DisplayName '${PEER_BLOCK_RULE}' -ErrorAction SilentlyContinue
if ($block) { Enable-NetFirewallRule -DisplayName '${PEER_BLOCK_RULE}' }
`.trim();
  }
  const lines = [
    `Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'DarkHelpDesk-CoopBlock-*' } | Remove-NetFirewallRule`,
    `$block = Get-NetFirewallRule -DisplayName '${PEER_BLOCK_RULE}' -ErrorAction SilentlyContinue`,
    `if ($block) { Disable-NetFirewallRule -DisplayName '${PEER_BLOCK_RULE}' }`,
  ];
  for (const range of complementaryPortRanges(tcpPorts)) {
    lines.push(blockRangeRule("TCP", range.start, range.end));
  }
  for (const range of complementaryPortRanges(udpPorts)) {
    lines.push(blockRangeRule("UDP", range.start, range.end));
  }
  if (tcpPorts.length === 0) {
    lines.push(blockRangeRule("TCP", 1, 65535));
  }
  if (udpPorts.length === 0) {
    lines.push(blockRangeRule("UDP", 1, 65535));
  }
  return lines.join("\n");
}

function uniquePorts(open: Array<{ port: number; protocol: ForwardProtocol }>, protocol: "TCP" | "UDP"): number[] {
  return [...new Set(open.filter((item) => item.protocol === protocol || item.protocol === "BOTH").map((item) => item.port))];
}

function blockRangeRule(protocol: "TCP" | "UDP", start: number, end: number): string {
  const port = start === end ? String(start) : `${start}-${end}`;
  const name = `DarkHelpDesk-CoopBlock-${protocol}-${start}-${end}`;
  return `New-NetFirewallRule -DisplayName '${name}' -Direction Inbound -Action Block -Protocol ${protocol} -LocalPort ${port} -RemoteAddress ${ZEROTIER_PEER_CIDR} -Profile Any -Description 'DarkHelpDesk co-op coordination with ${PEER_BLOCK_RULE}' | Out-Null`;
}

export function parseCoopInspect(stdout: string): Array<{ name: string; enabled: boolean; action: string; protocol: string; ports: string }> {
  const rules = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.trim().match(/^RULE=([^|]+)\|([^|]+)\|([^|]+)\|([^|]+)\|([^|]+)\|([^|]*)\|(.*)$/);
    if (!match) continue;
    rules.push({
      name: match[1],
      enabled: match[2].toLowerCase() === "true",
      action: match[4],
      protocol: match[5],
      ports: match[6],
    });
  }
  return rules;
}
