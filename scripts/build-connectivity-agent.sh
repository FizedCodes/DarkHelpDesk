#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root/agent"
go test ./...
mkdir -p "$root/tools/connectivity"
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-H windowsgui -s -w" -o "$root/tools/connectivity/dhd-connectivity-agent.exe" ./cmd/dhd-connectivity-agent
echo "Wrote $root/tools/connectivity/dhd-connectivity-agent.exe"
