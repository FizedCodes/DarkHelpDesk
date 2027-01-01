# DarkHelpDesk Companion (DC2)

Lab loads `tools/dc2/dhd-dc2.exe`. DarkHelpDesk never commits the binary.

Build on a machine with Go 1.22+:

```bash
./scripts/build-dc2-companion.sh
```

The companion installs as the visible Windows service `DHDCompanionDC2` (display name **DarkHelpDesk Companion (DC2)**). It is not a windowsgui binary, so the process stays visible in Task Manager.

See `docs/DC2-DDNS-FAILOVER.md` for Lab sshd, firewall, and router settings.
