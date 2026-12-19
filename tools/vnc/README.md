# Portable VNC tools

Drop a portable TightVNC or UltraVNC **server** binary here on Lab. DarkHelpDesk never commits these files.

Supported filenames:

- `tvnserver.exe` (TightVNC)
- `winvnc.exe` or `WinVNC.exe` (UltraVNC)

Example Lab path:

```text
D:\Lab\DarkHelpDesk\tools\vnc\tvnserver.exe
```

On Remote Desktop start, DarkHelpDesk reuses matching binaries in `%TEMP%\DarkHelpDesk-VNC\` when sizes and SHA-256 hashes match, otherwise it uploads them over SFTP. It pre-seeds the config (TightVNC registry or `ultravnc.ini`: loopback-only, `AllowLoopback=1`, no tray icon, one-time password) and adds a temporary firewall block rule. It then starts a temporary SYSTEM service (`<exe> -service`) bound to `127.0.0.1:5900`. When the session ends, it deletes the service and firewall rule, restores any pre-existing TightVNC registry settings, and leaves the dormant binaries in `%TEMP%\DarkHelpDesk-VNC\` for faster reconnects. **Clear VNC Cache** deletes that folder on demand.

Do not install VNC permanently on friends' PCs.
