#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root/streamer"
go test ./...
mkdir -p "$root/tools/webrtc"
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-H windowsgui -s -w" -o "$root/tools/webrtc/dhd-webrtc.exe" ./cmd/dhd-webrtc
echo "Wrote $root/tools/webrtc/dhd-webrtc.exe"
