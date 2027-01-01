# DarkHelpDesk Companion (DC2) and DDNS failover

DC2 is a persistent companion on each friend PC. It keeps Lab able to reach that PC when the DarkHelpDesk dashboard app is closed, and when Tailscale or ZeroTier is down.

## Failover design

The companion checks Lab every **2 minutes**:

1. TCP probe `lab.mouse-rudd.ts.net` (Tailscale), default port `3844`
2. TCP probe Lab's ZeroTier IP
3. If Lab blocks inbound ZeroTier (the existing `DarkHelpDesk-Block-ZeroTier-Inbound` rule), a listed ZeroTier peer for Lab still counts as mesh-up

If the mesh is up, **no reverse tunnel is opened**.

If the mesh misses **two consecutive** checks, the companion opens an **outbound** reverse-SSH tunnel to Lab through the DDNS endpoint. Lab then reaches the friend PC at `127.0.0.1:<per-host reverse SSH port>`.

When the mesh succeeds for two consecutive checks, the tunnel is **torn down**. This is the simpler design: the public SSH session exists only while the mesh is down.

Failed tunnel connects use exponential backoff with jitter (5 s base, 10 min cap). The agent never hammers Lab.

Each install has its **own** Ed25519 keypair. Keys are not shared across PCs. The agent uses key-only auth and pins Lab's SSH host key.

## What the operator must configure

Default values (all configurable in Settings or `.env`):

| Setting | Default |
| --- | --- |
| DDNS host | `ho44746.glddns.com` |
| Hardened SSH port | `47822` |
| Lab LAN IP | `192.168.5.110` |
| DC2 SSH user | `dhd-dc2` |
| Reverse port start | `23000` |

### Router (GL-MT3000)

- Forward **TCP 47822** (or the configured port) to **192.168.5.110:47822**
- Leave the existing Zomboid and Tailscale UDP 41641 forwards unchanged
- Do not forward friend-PC SSH ports

### Lab firewall

- Allow inbound **TCP 47822** to OpenSSH
- Keep `DarkHelpDesk-Block-ZeroTier-Inbound` as it is
- Reverse forwards bind **127.0.0.1 only**, so they do not need extra inbound rules

### Lab OpenSSH

1. Create a dedicated local user `dhd-dc2` with no interactive admin rights.
2. Add a second listener port without removing the current SSH setup:

```
Port 22
Port 47822
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
GatewayPorts no
AllowTcpForwarding remote
PermitListen 127.0.0.1:*
```

3. Restrict the DC2 user:

```
Match User dhd-dc2
    AuthenticationMethods publickey
    PasswordAuthentication no
    AllowTcpForwarding remote
    GatewayPorts no
    PermitTTY no
    X11Forwarding no
    AllowAgentForwarding no
    AuthorizedKeysFile C:/ProgramData/ssh/dhd-dc2_authorized_keys
    ForceCommand echo DarkHelpDesk DC2 reverse tunnel only
```

4. Copy `config/dc2-authorized_keys` from the DarkHelpDesk folder to `C:\ProgramData\ssh\dhd-dc2_authorized_keys` after generating installers. Each line is one friend PC key with `permitlisten` limited to that host's reverse ports.
5. Restart sshd.
6. Put Lab's host public key (`C:\ProgramData\ssh\ssh_host_ed25519_key.pub`) into Settings → DC2 host key pin.

### Friend PC

- Existing OpenSSH, ZeroTier firewall rules, and Lab's inbound SSH keys stay unchanged
- Double-click `Install-DarkHelpDesk-Companion-DC2.bat` as Administrator
- Confirm the first-run dialog
- Uninstall with `Uninstall-DarkHelpDesk-Companion-DC2.bat`

The service name is `DHDCompanionDC2`. The display name is `DarkHelpDesk Companion (DC2)`. A Scheduled Task named `DarkHelpDesk Companion DC2 Watchdog` starts the service if it is stopped. Both are visible and removable.

Logs: `%TEMP%\DarkHelpDesk-DC2\dc2.log`

## Dashboard

On Fleet, **Install DarkHelpDesk Companion (DC2)** downloads a per-PC zip containing:

- `dhd-dc2.exe`
- `dc2.json` (this host's DDNS host/port, reverse ports, provisioning token, private key, Lab host-key pin)
- install and uninstall `.bat` files

**Uninstall DC2** downloads the uninstaller bundle.

Host cards show **Mesh** or **DDNS fallback**.

## Security notes

The DDNS path exposes SSH on a public high port. Mitigations in this design:

- Key-only authentication
- Per-host keys
- Host-key pinning
- Nonstandard configurable port
- Reverse forwards limited to loopback and to that host's ports
- Connection backoff with jitter
- No Tailscale or Grok Bot login on the friend PC
- Honest service/process names; no hiding, spoofing, or anti-kill

Live reverse-tunnel testing against Lab/DDNS is pending operator setup of the router forward, Lab sshd listener, and firewall rule.
