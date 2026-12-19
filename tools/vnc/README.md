# Portable VNC tools

Drop a portable TightVNC or UltraVNC **server** binary here on Lab. DarkHelpDesk never commits these files.

Supported filenames:

- `tvnserver.exe` (TightVNC)
- `winvnc.exe` or `WinVNC.exe` (UltraVNC)

Example Lab path:

```text
D:\Lab\DarkHelpDesk\tools\vnc\tvnserver.exe
```

On Remote Desktop start, DarkHelpDesk uploads the binary over SFTP to `C:\Windows\Temp\dt-vnc\`, starts a temporary SYSTEM service bound to `127.0.0.1:5900`, and deletes the service plus temp folder when the session ends.

Do not install VNC permanently on friends' PCs.
