# DHD Connectivity Agent

The DHD Connectivity Agent keeps Lab able to reach the owner's own Windows PCs when the DarkHelpDesk dashboard is closed. Mesh (Tailscale and/or ZeroTier) stays the preferred path. A warm IPv6 reverse-SSH tunnel and a warm IPv4 DDNS reverse-SSH tunnel to Lab stay up in parallel.

This is for the owner's machines. The IPv4 leg uses `ho44746.glddns.com`. A VPS relay is future work: the installer writes a disabled `relay` config slot and the agent refuses to enable it.

## Service

The agent is a real Windows service:

| Item | Value |
| --- | --- |
| Display name | DHD Connectivity Agent |
| Service name | DHDConnectivityAgent |
| Account | LocalSystem |
| Start type | Automatic (starts at boot, before logon) |
| Window | None |
| Recovery | Restart on every failure after 1 second, 1 second, then 5 seconds; reset the failure count after 1 day |

Non-administrators cannot stop the service under the default service ACL. If a standard user kills the process, recovery starts it again.

The host binary is `dhd-connectivity-agent.exe`, a small Go service that drives Windows `ssh.exe`. Logs rotate in `%ProgramData%\DarkHelpDesk\ConnectivityAgent\agent.log`.

Build from the repo root:

```bash
scripts/build-connectivity-agent.sh
```

That cross-compiles windows/amd64 and writes `tools/connectivity/dhd-connectivity-agent.exe`.

## Routes

Mesh and IPv6 run in parallel. The agent health-checks mesh and reports status. It never restarts ZeroTier or Tailscale on its own.

The IPv6 and IPv4 tunnels are kept up continuously, each as its own ssh process:

```text
ssh -N -R 127.0.0.1:<ipv6ReversePort>:127.0.0.1:<hostSshPort> -p 47822 dhd-dc2@[Lab IPv6]
ssh -N -R 127.0.0.1:<ipv4ReversePort>:127.0.0.1:<hostSshPort> -p 47822 dhd-dc2@ho44746.glddns.com
```

They use separate Lab listen ports because two reverse forwards cannot share one port.

Default Lab target: `[2600:4040:7cd9:7100::110]` port `47822`. The address or hostname is configurable in Settings and in the installer bat, because the ISP prefix can change. Those settings live in `config/connectivity.json`. Startup does not write them into `config/dashboard.json`.

SSH options: `ExitOnForwardFailure=yes`, `ServerAliveInterval=30`, `ServerAliveCountMax=3`, `StrictHostKeyChecking=yes`, `AddressFamily=inet6`, per-host key, reconnect with capped backoff.

If the PC has no working IPv6, the agent reports `IPv6 unavailable` and retries occasionally without flooding the log.

LAN, Tailscale, ZeroTier, and the IPv6 reverse tunnel stay live in parallel. Up to three live tunnels is allowed.

Lab host keys are pinned in `known_hosts`:

- ED25519 `SHA256:R7NVDCKGmr3pBspbzfL2jCpAFGV1iCLCC5HGFxA/7BE`
- ECDSA `SHA256:ddsF1OcRHzhtMRlin8TDAhZM/lITTLFL0l+eHgMUp1Q`

## Lab side (already in place; do not reconfigure from this repo)

- sshd listens on 22 and 47822
- `Match LocalPort 47822` `AllowUsers dhd-dc2` until `Enable-Enrollment.ps1` narrows that Match to `User dhd-dc2` and adds `User dhd-enroll`
- `dhd-dc2` is key-only
- `AllowTcpForwarding remote`, `PermitListen 127.0.0.1:*`, `GatewayPorts no`, `PermitTTY no`
- `AuthorizedKeysFile C:/ProgramData/ssh/dhd-dc2_authorized_keys`
- The file ACL stays SYSTEM + Administrators only
- The router allows inbound IPv6 TCP 47822 to Lab's address
- The router forwards public IPv4 TCP 47822 to 192.168.5.110

Each install produces this authorized_keys line:

```text
restrict,port-forwarding,permitlisten="127.0.0.1:<ipv6-port>",permitlisten="127.0.0.1:<ipv4-port>" <key>
```

If the Lab DHD server can write that file, it appends the line itself. Otherwise the operator appends the line shown in the installer README.

## Dashboard

Fleet cards show mesh up/down, IPv6 tunnel up/down/unavailable, last seen, and which path the session is using.

**Add PC** downloads one generic `Install-DHD-Connectivity-Agent.bat`. The bat embeds the service binary, scripts, Lab host-key pins, Lab endpoints, an enrollment token, and the restricted `dhd-enroll` SSH key. The PC still generates its own host key and keeps that private key locally. Enrollment order is Tailscale HTTPS `https://lab.mouse-rudd.ts.net/api/connectivity/enroll`, then LAN or ZeroTier on port 3845, then IPv6 SSH to port 47822 as `dhd-enroll`. The dashboard itself stays on `127.0.0.1:3844`. Run `scripts/lab/Enable-Enrollment.ps1` on Lab before LAN, ZeroTier, or IPv6 enrollment. `scripts/lab/Disable-Enrollment.ps1` reverses it. Both scripts accept `-DryRun`.

The installer detects Tailscale, ZeroTier, IPv6, and Lab LAN, then chooses the legs:

- Lab on the LAN: install and join Tailscale and ZeroTier, plus the IPv6 reverse tunnel if IPv6 works.
- Lab remote and IPv6 works: set up the IPv6 reverse SSH link only. **Finish onboarding (add mesh leg)** later pushes Tailscale and ZeroTier over that link.
- Lab remote, IPv6 off, mesh already installed: use the mesh already on the PC.
- Lab remote, IPv6 off, no mesh: the installer asks for ZeroTier or Tailscale.

Tailscale join uses a one-time pre-authorized auth key, or a Tailscale API token that mints one key per bat. ZeroTier auto-authorizes when a Central API token is saved in `config/connectivity.json`; otherwise the fleet shows **ZeroTier pending approval**. Those secrets stay in `config/connectivity.json` and are redacted in API responses and logs.

**Reconnect mesh** is manual only. After a confirm dialog, Lab tells the agent (over whichever path is up, normally the IPv6 tunnel) to restart ZeroTier One and/or Tailscale, then shows the result. This is the only way the mesh gets restarted.

**Uninstall DHD Connectivity Agent** stays in the UI. The uninstaller stops and deletes the service and removes the binary, keys, known_hosts pin, and config. ZeroTier, Tailscale, and OpenSSH Server stay in place.

## Operator steps

1. Build the service binary with `scripts/build-connectivity-agent.sh` on the machine that generates installer bats.
2. Confirm Lab IPv6 host/port and the Tailscale/ZeroTier secrets in Settings. Update them if the ISP prefix changes, then regenerate installer bats.
3. On each owner PC, download `Install-DHD-Connectivity-Agent.bat` and double-click it once.
4. If Lab did not append the authorized_keys line, append the line shown in Settings to `C:/ProgramData/ssh/dhd-dc2_authorized_keys` and keep the SYSTEM+Administrators ACL.
5. On Lab, run `powershell -File scripts/lab/Enable-Enrollment.ps1 -DryRun`, then the same command without `-DryRun`, then restart DarkHelpDesk. Do not expose the dashboard on 3844 beyond loopback.
