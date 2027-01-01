# DarkHelpDesk

Private, self-hosted, Pterodactyl-inspired dark dashboard for managing and diagnosing authorized remote Windows PCs and servers from a Lab machine. Lab reaches each PC over an isolated ZeroTier SSH network (`10.241.0.0/16`). The dashboard itself is meant to stay on Lab, typically reached from your devices over Tailscale.

This is a local code-only application. Do not publish it to a public web host. Use only on systems you own or are explicitly authorized to administer. For interactive desktops, including PCs used by other people, obtain the local user's informed permission before capturing screens, audio, or controlling the session.

## What it does

- Fleet overview with add/edit/remove for remote hosts, live SSH-port reachability, last-seen times, and quick actions
- Interactive browser SSH console (`xterm.js` → WebSocket → `ssh2` PTY)
- One-click silent, read-only PowerShell diagnostics with live labeled logs and timestamped archives
- Silent multi-monitor screenshots via a hidden one-shot interactive scheduled task, SFTP download, and remote cleanup
- Visible repair runner that opens a PowerShell/CMD window on the remote user's desktop, then removes the one-shot task
- Live tail of `live-session.log` and a file browser for per-host session archives
- Optional dashboard PIN, localhost bind by default, and Windows helper scripts
- Direct native Windows ZeroTier SSH to `10.241.x.x:22` by default, with optional custom SOCKS5
- DHD Connectivity Agent on the owner's Windows PCs: a LocalSystem service that health-checks the mesh and keeps a warm IPv6 reverse-SSH tunnel to Lab
- On-demand Remote Desktop with WebRTC (default, video + audio mixer) and SSH-tunneled VNC/`noVNC` fallback
- SFTP file browser plus a one-level TreeSize Lite scanner and Quick Bloat Check
- Processes tab: silent live process table (CPU, RAM, GPU, disk impact, executable path), Show in Files, and guarded Kill
- One-click Network Check for SSH latency, throughput, Wi-Fi/adapter details, and Remote Desktop readiness
- Temporary LAN/router passthrough tunnels over the Lab SOCKS5 or Direct SSH path, plus a dashboard reverse proxy so router pages work from Tailscale/LTE
- Low-Data Mode for weak Wi-Fi/NAT or LTE, plus optional ZeroTier Central auto-discovery

## Requirements

- Node.js 20+
- OpenSSH client libraries via the `ssh2` Node package (no system `ssh` binary required)
- On each remote host: OpenSSH Server, a dedicated SSH key, and an interactive desktop session for screenshots and visible actions
- ZeroTier connectivity from Lab to each remote host on `10.241.0.0/16`

## Configuration

Copy the examples and edit them locally. Never commit real keys, IPs, or PINs.

```powershell
copy .env.example .env
copy config\hosts.example.json config\hosts.json
copy config\dashboard.example.json config\dashboard.json
```

Important `.env` values:

| Variable | Default | Purpose |
| --- | --- | --- |
| `BIND_HOST` | `127.0.0.1` | Listen address. Keep localhost unless you intentionally bind a Tailscale IP. |
| `PORT` | `3844` | Dashboard port. `8443` is also fine for local HTTP. |
| `LOG_ROOT` | `./data/logs` | Scan, screenshot, and live-session archives. On Lab use `D:\Lab\PC Help logs`. |
| `CONFIG_PATH` | `./config/hosts.json` | Remote host inventory. |
| `DASHBOARD_PIN` | empty | Optional PIN. Set this if the dashboard is reachable beyond localhost. |
| `PROBE_INTERVAL_MS` | `15000` | Background SSH-banner probe interval. |
| `PROBE_TIMEOUT_MS` | `2000` | SSH-banner probe timeout. |
| `VNC_TOOLS_DIR` | `./tools/vnc` | Lab folder for the portable VNC server binary. |
| `TUNNEL_PORT_START` | `18080` | First local port used by LAN tunnels. |
| `TUNNEL_PORT_END` | `18180` | Last local port used by LAN tunnels. |
| `TUNNEL_IDLE_MS` | `600000` | Close an idle LAN tunnel after this many milliseconds. |
| `CONNECTIVITY_PATH` | `./config/connectivity.json` | Connectivity Agent settings. Not stored in `dashboard.json`. |
| `DC2_LAB_IPV6_HOST` | `2600:4040:7cd9:7100::110` | Lab public IPv6 address or hostname for the warm reverse tunnel. |
| `DC2_LAB_IPV6_PORT` | `47822` | Lab OpenSSH port used by `dhd-dc2` reverse tunnels. |
| `DC2_LAB_TAILSCALE_HOST` | `lab.mouse-rudd.ts.net` | First mesh probe target from the agent. |
| `DC2_LAB_ZEROTIER_IP` | empty | Lab ZeroTier IP used as the second mesh probe. |
| `DC2_LAB_HOST_KEY` | empty | Lab OpenSSH host public key pin. Required before generating Connectivity Agent installers. |

`config/hosts.json` is gitignored. Each host stores a friendly name, hostname, ZeroTier IP, SSH username, SSH port, path to the private key **on Lab**, and notes.

Each host can also define a direct Lab SSH endpoint:

- `routes.lab`: used when SOCKS5 is turned off, usually the ZeroTier IP and port `22`, or a custom jump host/port

Older `hosts.json` files may still contain `routes.grokbot`, `routeOverride`, `primaryRoute`, and `autoFailover`. DarkHelpDesk loads those fields without error and ignores them for routing.

`config/dashboard.json` stores the optional custom SOCKS5 proxy (`socks5Enabled`, default `false`, `socks5Host` `127.0.0.1`, `socks5Port` `1080`) and Low-Data Mode (`relayMode`: `off` or `on`, default `off`). Status checks, the browser console, silent scans, screenshots, files, processes, Network Check, LAN tunnels, Remote Desktop, and `/api/status` connect directly over native Windows ZeroTier while SOCKS5 is off. Cards and the console show `via Direct` or `via SOCKS5`. A host is Online only after DarkHelpDesk receives an `SSH-2.0-` banner. Fleet and top-bar latency report TCP connect RTT, not the later SSH banner wait.

## Local development

Example checkout: `D:\MAyi\DarkHelpDesk`

```powershell
cd D:\MAyi\DarkHelpDesk
copy .env.example .env
copy config\hosts.example.json config\hosts.json
npm install
npm run dev
```

- API and WebSocket server: `http://127.0.0.1:3844`
- Vite UI: `http://127.0.0.1:5173` (proxies `/api` and `/ws` to the backend)

Useful commands:

```powershell
npm test
npm run build
npm start
```

`npm run build` typechecks the React client, builds the Vite UI into `dist/client`, and compiles the Express server into `dist/server`.

## Production self-hosting on Lab

Example install: `D:\Lab\DarkHelpDesk`

1. Copy the repo to `D:\Lab\DarkHelpDesk`.
2. Create `.env` and set:
   - `LOG_ROOT=D:\Lab\PC Help logs`
   - `BIND_HOST=127.0.0.1` if you only open the UI on Lab
   - `BIND_HOST=<Lab Tailscale IP>` and a strong `DASHBOARD_PIN` if you open the UI from another Tailscale device
3. Create `config\hosts.json` with the authorized remote hosts and Lab-local SSH key paths.
4. Run `scripts\Setup-Lab-Firewall.ps1` in an elevated PowerShell window. This blocks **inbound** traffic from `10.241.0.0/16` so managed PCs cannot initiate connections back into Lab.
5. On each target PC, run `scripts\Setup-Target-PC.ps1` (or `scripts\DarkTech-Support-Setup.bat`) as Administrator. This removes any legacy `DarkTech-ZeroTier-Block-Peers` rule, including a hardcoded Lab address, and keeps SSH scoped to `10.241.0.0/16` with key-only authentication.
6. Start with `scripts\start-darkhelpdesk.cmd`.

The start script creates missing `.env` / `hosts.json` files from the examples, installs dependencies if needed, builds if `dist` is missing, and launches `node dist\server\index.js`.

## Remote host SSH setup

On each remote host:

1. Install OpenSSH Server and confirm `sshd` is listening.
2. Create a dedicated local user or use an existing administrator account with the account holder's authorization.
3. Install Lab's public key in that user's `authorized_keys`.
4. Confirm Lab can reach `10.241.x.x:22` over ZeroTier.
5. Keep the matching private key on Lab only. Put its path in the host card.

Screenshots and visible actions create a one-shot interactive scheduled task so the work runs on the logged-on desktop. The SSH account needs permission to register and delete those tasks. Silent tasks (screenshots, monitor detection) start PowerShell through a windowless host (`wscript.exe` with window style 0, or `conhost.exe --headless` when Windows Script Host is disabled), so no console flashes. After screenshots, DarkHelpDesk stops and deletes the task and `C:\Windows\Temp\dt-cap`, retrying over a fresh SSH session if the first one dropped. A visible action opens a titled CMD/PowerShell window showing each step, closes it 10 seconds after finishing, then deletes the task and `C:\Windows\Temp\dt-act` (hard limit: 60 minutes). Everything else (diagnostics, TreeSize Lite, Network Check, Processes) runs directly in the SSH session, which has no desktop, so it cannot show windows, UAC prompts, or toasts.

Windows OpenSSH runs every command through `cmd.exe /c`, which rejects command lines over 8,191 characters ("The command line is too long."). So DarkHelpDesk never puts a script on the command line. Each run starts the same short `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand …` loader (under 500 characters), streams the real script as base64 over the SSH channel's stdin, then sends EOF. The loader reads stdin and runs it as one script block. This works the same whether the PC's default OpenSSH shell is `cmd.exe` or PowerShell, keeps multi-line scripts and exit codes intact, and writes no script file to the PC. Any command line longer than 8,000 characters is refused before it is sent.

## DHD Connectivity Agent

The owner's Windows PCs run a LocalSystem service named **DHD Connectivity Agent** (`DHDConnectivityAgent`). It starts at boot, health-checks Tailscale and ZeroTier, and keeps a warm outbound IPv6 reverse tunnel to Lab, with an optional IPv4 DDNS tunnel. Mesh stays preferred. The agent never restarts mesh software on its own; **Reconnect mesh** on the Fleet card is the only restart path. A SYSTEM watchdog task starts the agent if it is not running, and the agent restarts sshd if that service stops.

Build the service binary with `scripts/build-connectivity-agent.sh`, then use **Add PC** and **Download installer**. Copy `Install-DHD-Connectivity-Agent.bat` to the PC, double-click it, and pick how it connects. The same installer works on any number of PCs. **Uninstall DHD Connectivity Agent** stays in the UI.

Lab IPv6, sshd, and router notes are in `docs/CONNECTIVITY-AGENT.md`. Do not reconfigure Lab from this repo.

## VNC Backup

Separate from Live Session / Remote Desktop (which this does not replace and does not use): an operator can press **Start VNC Backup** on a PC's Fleet page and that PC uploads an independent JPEG desktop snapshot on an interval (default every 5 seconds, minimum 5, configurable in the panel). It is not WebRTC, VNC, RDP, or a video stream — each image is a single HTTPS upload, resized on the PC to at most 1280 px wide at JPEG quality 67, skipped when the screen is unchanged, and never written to the PC's disk or held beyond the one in-flight frame (captures never overlap).

The server keeps the desired state in `capture_jobs` (`id`, `device_id`, `desired_state` `running`/`stopped`, `interval_seconds`, `requested_by`, `created_at`, `updated_at`) under `<LOG_ROOT>/snapshots/`, so starting capture while a PC is offline simply applies when its agent reconnects. The per-PC agent authenticates with its own device token (issued/rotated from the panel, stored only as a hash server-side) and polls `GET /api/agent/devices/{deviceId}/capture-state`, uploads to `POST /api/agent/devices/{deviceId}/snapshots` with `capture_job_id`, `captured_at`, and a per-job sequence number, and acknowledges applied state — including `stopped`, normally within one ~3 s poll — at `POST /api/agent/devices/{deviceId}/capture-state/ack`. The panel shows the latest snapshot (refreshed only when a new one arrives), a paginated history, retention in days (configurable, pruned automatically), an audit log, and a status of `Running`, `Stopped`, `Offline`, or `Stale/Unknown` — a PC whose agent stops heartbeating is never shown `Running` indefinitely. Roles: the main dashboard PIN is admin; the optional `DASHBOARD_VIEWER_PIN` is a read-only viewer that cannot start or stop capture.

On Windows 10 and Windows 11 the agent runs as the `DarkHelpDeskSnapshotAgent` service (Session 0, polling and supervision only) plus a small per-user helper that captures the interactive desktop and is restarted if it exits. The installer compiles a tiny `ServiceBase` host with the in-box .NET Framework `csc.exe` (registering `powershell.exe` directly as a service fails with SCM error 1053), pins TLS 1.2 so Windows 10's PowerShell 5.1 negotiates HTTPS like Windows 11, and the helper sets per-monitor DPI awareness so scaled displays capture at full resolution. Prerequisites on the PC are only inbox components: Windows PowerShell 5.1 and .NET Framework 4.x. Install it from an elevated PowerShell prompt with the token from the PC's panel:

```powershell
.\agent\windows\Install-SnapshotAgent.ps1 -ServerBaseUrl http://<Lab>:3844 -DeviceId <host-id> -AgentToken <token>
```

Capture is started and stopped only from the web UI. The optional `DarkHelpDesk.SnapshotStatus.ps1` status window (titled VNC Backup) is just a viewer — closing it does not stop the service, the helper, or capture.

## Portable WebRTC streamer for Remote Desktop

WebRTC is the default Remote Desktop engine. Build the portable Windows streamer on Lab:

```bash
./scripts/build-webrtc-streamer.sh
```

That writes `tools/webrtc/dhd-webrtc.exe`. On Connect, DarkHelpDesk reuses `%TEMP%\DarkHelpDesk-WebRTC\` when the SHA-256 matches, otherwise it uploads the binary over SFTP, starts a hidden scheduled task bound to `127.0.0.1:5910`, and relays signaling plus media through the existing SSH session. The Audio Mixer controls master volume, per-app Windows sessions, and an optional **Capture Mic** toggle that stays off by default. If WebRTC tools are missing or the streamer cannot start, use **Fall back to VNC**.

## Portable VNC tools for Remote Desktop

Remote Desktop never installs VNC permanently on a remote host. Drop a portable server binary on Lab:

```text
tools/vnc/tvnserver.exe
```

or

```text
tools/vnc/winvnc.exe
```

See `tools/vnc/README.md`. On Connect, DarkHelpDesk reuses matching portable binaries in `%TEMP%\DarkHelpDesk-VNC\` when the sizes and SHA-256 hashes match, otherwise it uploads them over SFTP. It then starts a temporary Windows `SYSTEM` service bound to `127.0.0.1:5900` with a one-time password, and bridges the browser `noVNC` client through the existing SSH session. Before the service starts, every setting is pre-seeded (TightVNC registry under `HKLM\SOFTWARE\TightVNC\Server`, or `ultravnc.ini` next to `winvnc.exe`): loopback-only with `AllowLoopback=1`, port 5900, no HTTP viewer, no tray icon, and the session password. A temporary inbound firewall block rule for the binary means Windows Defender Firewall never asks. If port 5900 is already taken, or the server binds anything other than loopback, startup is aborted and cleaned up. Disconnect, an unattached session (90 s), a dropped SSH connection, or server shutdown stops and deletes the service and firewall rule, restores any pre-existing TightVNC registry settings, and leaves the dormant binaries in `%TEMP%\DarkHelpDesk-VNC\` for a faster reconnect. **Clear VNC Cache** deletes that folder on demand. The next Connect also sweeps leftovers from a crash. The SSH account must be an administrator so the temporary service can start and UAC prompts stay visible.

If the binary is missing, the Remote Desktop page shows a setup hint instead of starting a session.

Toolbar controls: View-Only (on by default), a View-Only / Control Active pill, a rebindable toggle hotkey (`Alt+Shift+V` / `Option+Shift+V`), clipboard sync, Ctrl+Alt+Del, quality, Side-by-side or Native layout, a Live / Connecting / Disconnected / Idle status pill, display pre-detect over SSH, Grab Screenshot in a popup, and Clear VNC Cache.

## Files and TreeSize Lite

The Files tab uses the SSH SFTP subsystem. Browse with the directory tree, breadcrumbs, and pins for `C:\`, Desktop, Downloads, `AppData\Local`, Temp, and `C:\ProgramData`. Drag files onto the listing to upload helper scripts, or download logs and crash dumps back to Lab. Rename and delete ask for confirmation.

**Scan this folder** measures only the currently open directory, one child at a time, at BelowNormal priority. It does not crawl the whole drive unless you open that drive and start the scan yourself. **Cancel scan** stops the remote PowerShell immediately. **Quick Bloat Check** measures Downloads, Temp, AppData, `Windows\SoftwareDistribution`, CrashDumps, Recycle Bin, and common game folders.

## Processes

The **Processes** tab takes a silent, read-only snapshot over Lab SOCKS5 or Direct SSH. Press **Refresh**, or turn on auto-refresh every 5 s or 10 s. Auto-refresh is off by default and pauses while the browser tab is hidden. The sticky load bar polls every 5 s, or every 10 s while Low-Data Mode is ON. Each snapshot samples `Win32_Process` twice about one second apart:

- **CPU %** is normalized across logical cores, like Task Manager.
- **RAM** is the working set.
- **GPU %** comes from `\GPU Engine(*)\Utilization Percentage`, taking the busiest engine type per PID. It falls back to the WMI GPU class on localized Windows, and shows `N/A` when the driver has no GPU counters.
- **Disk / Impact** shows I/O bytes per second plus a high/medium/low badge.
- **Executable path** shows the full `.exe` path, or `System / Protected` when Windows restricts it.

Search by name, PID, or path, sort by Name, PID, CPU, RAM, GPU, or Disk, and toggle **User Apps Only** / **All Processes**. **Show in Files** opens the executable's folder in the Files tab.

**Kill** asks for confirmation and can optionally kill the whole process tree (`/T`). It force-stops silently with `Stop-Process -Force`, falling back to `taskkill /F /PID`. These processes can never be killed: `System`, `Idle`, `smss`, `csrss`, `wininit`, `services`, `lsass`, `winlogon`, `sshd`, `zerotier-one_x64`, `zerotier-one`, and `tailscaled`. The block applies in the UI, in the API, and again on the PC itself. The PC-side check also covers the PowerShell session's own SSH ancestry, any protected process inside a tree, and a PID that was reused by a different program since the last refresh.

## Network Check

**Network Check (~5s)** is grouped into Wi-Fi / Connection, IP & Router / Hop Stats, and Speed & Ping gauges. It measures SSH latency and jitter, a short SFTP throughput probe, and a Cloudflare download from the target PC. Adapter/Wi-Fi inspection, ZeroTier path status (`DIRECT` vs `RELAY`), and a 3-hop test (default gateway, `1.1.1.1`, then DNS) stay read-only. When SOCKS5 is off, ZeroTier path comes from Lab's native Windows CLI (`zerotier-cli.bat peers` or `zerotier-one_x64.exe -q peers`). The result includes a **Remote Desktop Ready** badge (`Smooth`, `Low-Quality Only`, `Relay / Low-Data OK`, or `CLI Only`) and a plain-English verdict.

## LAN / router tunnel

The LAN Tunnel panel detects the remote host's default gateway and can open router admin on ports 80 or 443. You can also enter a custom private LAN target such as `192.168.100.1:80`. DarkHelpDesk still binds a temporary listener on Lab using `BIND_HOST` and a free port from `TUNNEL_PORT_START`–`TUNNEL_PORT_END`, then forwards that port over Lab SOCKS5 or Direct SSH. HTTP and HTTPS tunnels also bind a root-path reverse proxy on `0.0.0.0` at that same temporary port, so Tailscale/LTE browsers can open `http://<dashboard-host>:<port>/` with native router SPA paths. The proxy forwards WebSocket upgrades, accepts self-signed router certificates, and strips `X-Frame-Options` plus CSP `frame-ancestors` so the embedded preview can render. **Close Tunnel** tears the listener down immediately, and idle tunnels expire automatically.

Lab reaches `10.241.x.x:22` over native Windows ZeroTier by default. Optional ZeroTier Central API credentials in Settings enable **Sync / Discover from ZeroTier**. A custom SOCKS5 proxy remains available under Settings → Advanced and stays off unless enabled.

**Low-Data Mode** is OFF by default. OFF uses lossless PNG screenshots, Quality 6 VNC, and 5 s Processes load polling. ON uses quality-85 JPEG screenshots, Quality 4 VNC, cached `%TEMP%\DarkHelpDesk-VNC\` binaries, and 10 s Processes load polling.

## Silent diagnostics

Silent Scan runs a read-only PowerShell suite over SSH: OS/hardware, uptime, CPU/RAM/disk, GPU/driver, top processes, recent Critical/Error System and Application events, network/ZeroTier adapters, and audio/device errors. Output streams to the UI as:

```text
[Alex | ALEX-PC | 15:04:05] ...
```

The same lines append to `<LOG_ROOT>\live-session.log` with start/end banners. A timestamped copy is saved at:

```text
<LOG_ROOT>\<FriendName> (<Hostname>)\<YYYY-MM-DD_HH-mm-ss>\verbose-scan.log
```

A short `diagnosis.md` is written beside it.

## Visible actions

Built-in presets:

- Flush DNS & Winsock Reset
- Restart Windows Audio
- Check System Files (`sfc /verifyonly`)
- Clear User Temp

You can also run custom PowerShell. The remote window prints each step and closes 10 seconds after finishing (`timeout /t 10`).

## Security notes

- Default bind is localhost.
- Enable `DASHBOARD_PIN` before exposing the UI on Tailscale.
- SSH private keys stay on Lab and are never stored in git.
- Archive browsing rejects path traversal outside `LOG_ROOT`.
- The firewall helper keeps the ZeroTier path one-way: Lab → remote hosts.
- Silent Scan is read-only. Visible actions are explicit and appear on the remote user's screen.
- Remote Desktop, file transfer, Network Check, and LAN tunnels all ride the existing SSH/SFTP session. Remote hosts do not need a permanent VNC install.
- LAN tunnels accept private/local IPv4 targets only and bind on Lab using `BIND_HOST`.

## Tests

```powershell
npm test
```

The suite covers host config CRUD/validation, live-log formatting and archiving, archive path-traversal protection and cleanup, Lab SOCKS5 route planning, SSH-banner probes with TCP RTT latency, Low-Data Mode defaults, the main API endpoints, SFTP path validation, physical monitor sorting, log colorizer parsing, SSH KEX exclusion, SOCKS5 socket handoff, target PC firewall setup, network verdicts, tunnel lifecycle/cleanup, Remote Desktop / Files / Network / LAN Tunnel routes, the tunnel reverse proxy, the SOCKS5 dialer, scan/VNC progress, ZeroTier discovery, Connectivity Agent installer/uninstaller scripts, parallel mesh and IPv6 route state, authorized_keys lines, and the Reconnect mesh command path.
