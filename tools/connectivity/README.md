# DHD Connectivity Agent binary

Build the Windows service host from the repo root:

```bash
scripts/build-connectivity-agent.sh
```

That writes `tools/connectivity/dhd-connectivity-agent.exe` (windows/amd64, no console window). The dashboard installer zip includes this binary. Do not commit the exe.
