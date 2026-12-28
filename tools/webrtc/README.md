# Portable WebRTC streamer

Lab loads `tools/webrtc/dhd-webrtc.exe`. DarkHelpDesk never commits the binary.

Build on a machine with Go 1.22+:

```bash
./scripts/build-webrtc-streamer.sh
```

Or from the repo root:

```bash
cd streamer
go test ./...
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -ldflags="-H windowsgui -s -w" -o ../tools/webrtc/dhd-webrtc.exe ./cmd/dhd-webrtc
```

On Connect, DarkHelpDesk reuses `%TEMP%\DarkHelpDesk-WebRTC\dhd-webrtc.exe` when the size and SHA-256 match, otherwise it uploads the binary over SFTP. The streamer is started with a hidden scheduled task in the active desktop session, binds `127.0.0.1:5910` only, and is bridged to the browser through the existing SSH session. Disconnect stops the task and leaves the cached binary in place. **Clear WebRTC Cache** deletes that folder on demand.

If the binary is missing, Remote Desktop can fall back to the portable VNC engine.
