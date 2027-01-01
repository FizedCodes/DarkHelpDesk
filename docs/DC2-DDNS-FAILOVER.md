# DarkHelpDesk Companion (DC2) and DDNS failover

DC2 keeps Lab able to reach a friend PC when the DarkHelpDesk dashboard is closed, and when Tailscale or ZeroTier is down.

The friend PC is behind NAT, so inbound sshd on that PC is not enough. DC2 uses the **built-in OpenSSH client** to dial **out** to Lab and hold a reverse tunnel. There is no extra companion binary and no Windows service.

## Failover design

A visible Scheduled Task named **DarkHelpDesk Companion (DC2)** runs `DC2-Watch.ps1` at boot and every **2 minutes**. Each run is one health check. If the task is stopped, the next interval starts it again.

1. TCP probe `lab.mouse-rudd.ts.net` (Tailscale), default port `3844`
2. TCP probe Lab's ZeroTier IP
3. If Lab blocks inbound ZeroTier, a listed ZeroTier peer for Lab still counts as mesh-up

If the mesh is up, **no reverse tunnel is opened**.

If the mesh misses **two consecutive** checks, the watcher starts:

```text
ssh -N -R 127.0.0.1:<labReversePort>:127.0.0.1:<friendSshPort> ...
```

against `ho44746.glddns.com` on the configured hardened port. Lab then reaches the friend PC at `127.0.0.1:<labReversePort>`.

When the mesh succeeds for two consecutive checks, the tunnel process is **dropped**. This is the simpler design: the public SSH session exists only while the mesh is down.

SSH options: `ServerAliveInterval=30`, `ServerAliveCountMax=3`, `ExitOnForwardFailure=yes`, `-N`, key-only auth, `StrictHostKeyChecking=yes`, per-host `known_hosts` pin. Failed connects use exponential backoff with jitter.

Each install has its **own** Ed25519 keypair. Keys are not shared across PCs.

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
- Reverse forwards bind **127.0.0.1 only**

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
```

4. Copy `config/dc2-authorized_keys` to `C:\ProgramData\ssh\dhd-dc2_authorized_keys` after generating installers. Each line is one friend PC key with `restrict,port-forwarding,no-pty`, `permitlisten` for that host's reverse SSH port, and a dummy `permitopen` so the key cannot open other forwards.
5. Restart sshd.
6. Put Lab's host public key into Settings → DC2 host key pin.

### Friend PC

- Existing OpenSSH server, ZeroTier firewall rules, and Lab's inbound SSH keys stay unchanged
- Double-click `DarkTech-Support-Setup-DC2.bat` or `Install-DarkHelpDesk-Companion-DC2.bat` as Administrator
- Confirm the first-run dialog
- Uninstall with `Uninstall-DarkHelpDesk-Companion-DC2.bat`

The Scheduled Task name is `DarkHelpDesk Companion (DC2)`. It is visible in Task Scheduler and removable. Config and keys live in `%ProgramData%\DarkHelpDesk-DC2\`. Logs: `%TEMP%\DarkHelpDesk-DC2\dc2.log`.

## Dashboard

On Fleet, **Install DarkHelpDesk Companion (DC2)** downloads a per-PC zip containing the onboarding scripts, this host's `dc2.json`, private key, public key, `known_hosts` pin, and provisioning token.

**Uninstall DC2** downloads the uninstaller bundle.

Host cards show **Mesh** or **DDNS fallback**.

## Security notes

The DDNS path exposes SSH on a public high port. Mitigations:

- Key-only authentication
- Per-host keys
- Host-key pinning
- Nonstandard configurable port
- Reverse forwards limited to loopback and to that host's SSH port
- Connection backoff with jitter
- Built-in OpenSSH only; no extra binary
- Honest task name; no hiding, spoofing, or anti-kill

Live reverse-tunnel testing against Lab/DDNS is pending operator setup of the router forward, Lab sshd listener, and firewall rule.
