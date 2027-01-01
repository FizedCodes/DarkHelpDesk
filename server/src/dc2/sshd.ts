export function labSshdSnippet(opts: { port: number; sshUser: string; authorizedKeysPath: string }): string {
  return [
    "# Existing Lab OpenSSH layout. Do not reconfigure Lab from this repo.",
    "# sshd listens on 22 and 47822.",
    `# Match LocalPort ${opts.port} AllowUsers ${opts.sshUser}`,
    "PubkeyAuthentication yes",
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "GatewayPorts no",
    "AllowTcpForwarding remote",
    "PermitListen 127.0.0.1:*",
    "PermitTTY no",
    `AuthorizedKeysFile ${opts.authorizedKeysPath}`,
    "",
    `# Per-host authorized_keys line:`,
    `# restrict,port-forwarding,permitlisten="127.0.0.1:<port>" <key>`,
    "",
  ].join("\n");
}

export function operatorChecklist(opts: {
  labIpv6Host: string;
  labIpv6Port: number;
  sshUser: string;
}): string[] {
  return [
    `Home internet is carrier-grade NAT, so there is no public IPv4. The warm reverse tunnel uses Lab IPv6 ${opts.labIpv6Host} port ${opts.labIpv6Port}.`,
    `Router: allow inbound IPv6 TCP ${opts.labIpv6Port} only to Lab's address. Do not forward this port to another PC.`,
    `Lab OpenSSH already listens on 22 and ${opts.labIpv6Port}. Match LocalPort ${opts.labIpv6Port} AllowUsers ${opts.sshUser}.`,
    `${opts.sshUser} is key-only, AllowTcpForwarding remote, PermitListen 127.0.0.1:*, GatewayPorts no, PermitTTY no.`,
    `AuthorizedKeysFile is C:/ProgramData/ssh/dhd-dc2_authorized_keys and stays SYSTEM+Administrators only.`,
    "Each owner PC has its own key. Append restrict,port-forwarding,permitlisten=\"127.0.0.1:<port>\" <key> or let Lab append it.",
    "Lab IPv6 prefix can change. Update Lab IPv6 host in Settings and regenerate the installer zip.",
    "VPS relay is future work. The relay route slot stays disabled.",
    "Do not deploy or reconfigure Lab from this change.",
  ];
}
