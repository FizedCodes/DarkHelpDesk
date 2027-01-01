#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root/companion"
go test ./...
mkdir -p "$root/tools/dc2"
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$root/tools/dc2/dhd-dc2.exe" ./cmd/dhd-dc2
echo "Wrote $root/tools/dc2/dhd-dc2.exe"
