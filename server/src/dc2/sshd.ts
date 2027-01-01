export function labSshdSnippet(opts: { port: number; sshUser: string; authorizedKeysPath: string }): string {
  return [
    "# DarkHelpDesk DC2 reverse-tunnel listener. Apply on Lab OpenSSH, then restart sshd.",
    `# Keep the existing ZeroTier/Tailscale SSH setup unchanged.`,
    `Port ${opts.port}`,
    "PubkeyAuthentication yes",
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "PermitRootLogin no",
    "GatewayPorts no",
    "AllowTcpForwarding remote",
    "PermitListen 127.0.0.1:*",
    "",
    `Match User ${opts.sshUser}`,
    "    AuthenticationMethods publickey",
    "    PasswordAuthentication no",
    "    AllowTcpForwarding remote",
    "    GatewayPorts no",
    "    PermitTTY no",
    "    X11Forwarding no",
    "    AllowAgentForwarding no",
    `    AuthorizedKeysFile ${opts.authorizedKeysPath}`,
    '    ForceCommand echo DarkHelpDesk DC2 reverse tunnel only',
    "",
  ].join("\n");
}

export function operatorChecklist(opts: {
  ddnsHost: string;
  ddnsPort: number;
  labLanIp: string;
  sshUser: string;
}): string[] {
  return [
    `Router GL-MT3000: forward TCP ${opts.ddnsPort} to Lab ${opts.labLanIp}:${opts.ddnsPort}. Do not forward this port to a friend PC.`,
    `Lab Windows Firewall: allow inbound TCP ${opts.ddnsPort} to OpenSSH. Leave the existing ZeroTier inbound block in place.`,
    `Lab OpenSSH: listen on TCP ${opts.ddnsPort} in addition to any existing ports. Do not disable the current ZeroTier SSH path.`,
    `Create a dedicated local user ${opts.sshUser} with no interactive admin rights. Key-only auth. No password login.`,
    "Install the generated authorized_keys lines for that user. Each friend PC has its own key; never reuse one key across PCs.",
    "GatewayPorts must stay off so reverse forwards bind 127.0.0.1 only.",
    `Friend PCs connect outbound to ${opts.ddnsHost}:${opts.ddnsPort} with host-key pinning and exponential backoff.`,
    "Existing friend-PC OpenSSH, ZeroTier firewall rules, and Lab's outbound SSH keys stay unchanged.",
  ];
}
