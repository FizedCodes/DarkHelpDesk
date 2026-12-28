import { normalizeProcessName, PROTECTED_PROCESS_NAMES } from "./guard.js";

export const PROCESS_JSON_MARKER = "DHD_PROCESSES=";
export const KILL_MARKER = "DHD_KILL=";
export const LOAD_JSON_MARKER = "DHD_LOAD=";

function powershellWatchdog(timeoutMs: number): string {
  return `
$dhdWatchdogCallback = [System.Threading.TimerCallback]{ [Environment]::Exit(124) }
$dhdWatchdog = New-Object System.Threading.Timer($dhdWatchdogCallback, $null, ${timeoutMs}, -1)
`.trim();
}

/** Lightweight CPU / RAM / GPU sample for the sticky Processes load bar. */
export const LOAD_QUERY_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
${powershellWatchdog(18_000)}
$cpu = $null
try {
  $cpu = [math]::Round((Get-CimInstance -ClassName Win32_Processor -OperationTimeoutSec 5 | Measure-Object -Property LoadPercentage -Average).Average, 1)
} catch {}
$os = Get-CimInstance -ClassName Win32_OperatingSystem -OperationTimeoutSec 5
$totalKb = [double]$os.TotalVisibleMemorySize
$freeKb = [double]$os.FreePhysicalMemory
$ramTotalGb = [math]::Round($totalKb / 1MB, 2)
$ramUsedGb = [math]::Round(($totalKb - $freeKb) / 1MB, 2)
$ramPercent = if ($totalKb -gt 0) { [math]::Round((($totalKb - $freeKb) / $totalKb) * 100, 1) } else { $null }
$gpu = $null
$gpuTemp = $null
$vramUsedMb = $null
$vramTotalMb = $null
try {
  $nvsmiExe = Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue
  if (-not $nvsmiExe) { $nvsmiExe = Get-Command nvidia-smi -ErrorAction SilentlyContinue }
  if ($nvsmiExe) {
    $nvsmiOut = [IO.Path]::GetTempFileName()
    $nvsmiErr = [IO.Path]::GetTempFileName()
    try {
      $nvsmiProc = Start-Process -FilePath $nvsmiExe.Source -ArgumentList @('--query-gpu=utilization.gpu,temperature.gpu,memory.used,memory.total','--format=csv,noheader,nounits') -NoNewWindow -PassThru -RedirectStandardOutput $nvsmiOut -RedirectStandardError $nvsmiErr
      if ($nvsmiProc -and $nvsmiProc.WaitForExit(2500) -and $nvsmiProc.ExitCode -eq 0) {
        $nvsmi = Get-Content -LiteralPath $nvsmiOut -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($nvsmi) {
          $parts = $nvsmi.ToString().Split(',') | ForEach-Object { $_.Trim() }
          if ($parts.Count -ge 1 -and $parts[0] -match '^[0-9.]+$') { $gpu = [double]$parts[0] }
          if ($parts.Count -ge 4) {
            $gpuTemp = [double]$parts[1]
            $vramUsedMb = [double]$parts[2]
            $vramTotalMb = [double]$parts[3]
          }
        }
      } elseif ($nvsmiProc) {
        Stop-Process -Id $nvsmiProc.Id -Force -ErrorAction SilentlyContinue
      }
    } finally {
      Remove-Item -LiteralPath $nvsmiOut, $nvsmiErr -Force -ErrorAction SilentlyContinue
    }
  }
} catch {}
if ($null -eq $gpu) {
  try {
    $engines = @(Get-CimInstance -ClassName Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -OperationTimeoutSec 3 -ErrorAction Stop)
    if ($engines.Count -gt 0) {
      $gpu = [math]::Round((($engines | Measure-Object -Property UtilizationPercentage -Maximum).Maximum), 1)
    }
  } catch { $gpu = $null }
}
$batteryPercent = $null
$batteryCharging = $null
$batteryPlugged = $null
$deviceKind = 'Unknown'
try {
  $chassis = @(Get-CimInstance -ClassName Win32_SystemEnclosure -OperationTimeoutSec 5 | ForEach-Object { @($_.ChassisTypes) } | ForEach-Object { [int]$_ })
  $laptopChassis = @(8, 9, 10, 11, 12, 14, 18, 21, 30, 31, 32)
  $bats = @(Get-CimInstance -ClassName Win32_Battery -OperationTimeoutSec 5)
  if (($chassis | Where-Object { $laptopChassis -contains $_ }) -or $bats.Count -gt 0) { $deviceKind = 'Laptop' }
  elseif ($chassis.Count -gt 0) { $deviceKind = 'Desktop' }
  $bat = $bats | Select-Object -First 1
  if ($bat) {
    if ($null -ne $bat.EstimatedChargeRemaining) { $batteryPercent = [int]$bat.EstimatedChargeRemaining }
    $code = [int]$bat.BatteryStatus
    $batteryCharging = ($code -eq 2 -or $code -eq 6 -or $code -eq 7 -or $code -eq 8 -or $code -eq 9)
    $batteryPlugged = ($code -eq 2 -or $batteryCharging)
  }
} catch {}
$payload = [pscustomobject]@{
  cpuPercent = $cpu
  ramUsedGb = $ramUsedGb
  ramTotalGb = $ramTotalGb
  ramPercent = $ramPercent
  gpuPercent = $gpu
  gpuTempC = $gpuTemp
  vramUsedMb = $vramUsedMb
  vramTotalMb = $vramTotalMb
  sampledAt = (Get-Date).ToString('o')
  batteryPercent = $batteryPercent
  batteryCharging = $batteryCharging
  batteryPluggedIn = $batteryPlugged
  deviceKind = $deviceKind
}
Write-Output ('${LOAD_JSON_MARKER}' + ($payload | ConvertTo-Json -Compress))
`.trim();

export interface SystemLoad {
  cpuPercent: number | null;
  ramUsedGb: number | null;
  ramTotalGb: number | null;
  ramPercent: number | null;
  gpuPercent: number | null;
  gpuTempC: number | null;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  sampledAt: string;
  batteryPercent?: number | null;
  batteryCharging?: boolean | null;
  batteryPluggedIn?: boolean | null;
  deviceKind?: "Laptop" | "Desktop" | "Unknown";
}

export function parseLoadOutput(stdout: string): SystemLoad {
  const line = stdout
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.startsWith(LOAD_JSON_MARKER));
  if (!line) throw new Error("System load query returned no data");
  const parsed = JSON.parse(line.slice(LOAD_JSON_MARKER.length)) as Partial<SystemLoad>;
  return {
    cpuPercent: numberOrNull(parsed.cpuPercent),
    ramUsedGb: numberOrNull(parsed.ramUsedGb),
    ramTotalGb: numberOrNull(parsed.ramTotalGb),
    ramPercent: numberOrNull(parsed.ramPercent),
    gpuPercent: numberOrNull(parsed.gpuPercent),
    gpuTempC: numberOrNull(parsed.gpuTempC),
    vramUsedMb: numberOrNull(parsed.vramUsedMb),
    vramTotalMb: numberOrNull(parsed.vramTotalMb),
    sampledAt: typeof parsed.sampledAt === "string" ? parsed.sampledAt : new Date().toISOString(),
    batteryPercent: numberOrNull(parsed.batteryPercent),
    batteryCharging: typeof parsed.batteryCharging === "boolean" ? parsed.batteryCharging : null,
    batteryPluggedIn: typeof parsed.batteryPluggedIn === "boolean" ? parsed.batteryPluggedIn : null,
    deviceKind: parsed.deviceKind === "Laptop" || parsed.deviceKind === "Desktop" ? parsed.deviceKind : "Unknown",
  };
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Read-only snapshot run directly in the SSH session (never on the friend's
 * desktop, so it cannot open a window). CPU and I/O are deltas between two
 * Win32_Process samples about one second apart, normalized by logical core
 * count like Task Manager. GPU Engine utilization comes from the WMI GPU
 * performance class with a short CIM timeout; missing counters become "no GPU data".
 */
export const PROCESS_QUERY_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
${powershellWatchdog(40_000)}
try { (Get-Process -Id $PID).PriorityClass = 'BelowNormal' } catch {}
$cores = [Environment]::ProcessorCount
if (-not $cores -or $cores -lt 1) { $cores = 1 }
$props = 'ProcessId','ParentProcessId','Name','ExecutablePath','KernelModeTime','UserModeTime','WorkingSetSize','ReadTransferCount','WriteTransferCount','OtherTransferCount','SessionId'
$sw = [Diagnostics.Stopwatch]::StartNew()
$first = @{}
foreach ($p in @(Get-CimInstance -ClassName Win32_Process -Property $props -OperationTimeoutSec 5)) { $first[[int]$p.ProcessId] = $p }
$t1 = $sw.Elapsed.TotalMilliseconds / 2
$gpu = @{}
$gpuAvailable = $false
$samples = $null
try {
  $samples = @(Get-CimInstance -ClassName Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -OperationTimeoutSec 3 -ErrorAction Stop | ForEach-Object {
    [pscustomobject]@{ InstanceName = [string]$_.Name; CookedValue = [double]$_.UtilizationPercentage }
  })
  if ($samples.Count -gt 0) { $gpuAvailable = $true }
} catch { $samples = $null }
if ($gpuAvailable) {
  $perEngine = @{}
  foreach ($s in $samples) {
    if ([string]$s.InstanceName -match 'pid_(\\d+)_.*engtype_(.+)$') {
      $key = $matches[1] + '|' + $matches[2]
      $perEngine[$key] = [double]$perEngine[$key] + [double]$s.CookedValue
    }
  }
  foreach ($k in $perEngine.Keys) {
    $gpuPid = [int]($k.Split('|')[0])
    if (-not $gpu.ContainsKey($gpuPid) -or $perEngine[$k] -gt $gpu[$gpuPid]) { $gpu[$gpuPid] = $perEngine[$k] }
  }
}
while ($sw.ElapsedMilliseconds -lt 1000) { Start-Sleep -Milliseconds 100 }
$secondStart = $sw.Elapsed.TotalMilliseconds
$second = @(Get-CimInstance -ClassName Win32_Process -Property $props -OperationTimeoutSec 5)
$t2 = ($secondStart + $sw.Elapsed.TotalMilliseconds) / 2
$elapsedMs = [math]::Max(1.0, $t2 - $t1)
$rows = foreach ($p in $second) {
  $id = [int]$p.ProcessId
  $prev = $first[$id]
  $cpu = $null
  $io = $null
  if ($prev) {
    $cpuDelta = ([double]$p.KernelModeTime + [double]$p.UserModeTime) - ([double]$prev.KernelModeTime + [double]$prev.UserModeTime)
    $cpu = [math]::Round((($cpuDelta / 10000.0) / ($elapsedMs * $cores)) * 100.0, 2)
    $ioNow = [double]$p.ReadTransferCount + [double]$p.WriteTransferCount + [double]$p.OtherTransferCount
    $ioPrev = [double]$prev.ReadTransferCount + [double]$prev.WriteTransferCount + [double]$prev.OtherTransferCount
    $io = [math]::Round(($ioNow - $ioPrev) / ($elapsedMs / 1000.0), 0)
  }
  $gpuValue = $null
  if ($gpuAvailable) {
    if ($gpu.ContainsKey($id)) { $gpuValue = [math]::Round([double]$gpu[$id], 2) } else { $gpuValue = 0 }
  }
  [pscustomobject]@{
    pid = $id
    ppid = [int]$p.ParentProcessId
    name = [string]$p.Name
    path = [string]$p.ExecutablePath
    session = [int]$p.SessionId
    cpu = $cpu
    ws = [double]$p.WorkingSetSize
    io = $io
    gpu = $gpuValue
  }
}
$payload = [pscustomobject]@{
  cores = $cores
  gpuAvailable = $gpuAvailable
  elapsedMs = [math]::Round($elapsedMs, 0)
  processes = @($rows)
}
Write-Output ('${PROCESS_JSON_MARKER}' + ($payload | ConvertTo-Json -Compress -Depth 4))
`.trim();

export interface KillScriptOptions {
  pid: number;
  tree: boolean;
  expectedName?: string;
}

/**
 * Re-checks every guardrail on the PC itself (actual name behind the PID,
 * protected list, Lab's own SSH session ancestry, and every descendant when
 * killing a tree) before force-killing, children first. Runs silently in the
 * SSH session.
 */
export function killProcessScript({ pid, tree, expectedName }: KillScriptOptions): string {
  if (!Number.isInteger(pid) || pid < 0) throw new Error("Invalid PID");
  const expected = expectedName ? normalizeProcessName(expectedName).replace(/'/g, "''") : "";
  const protectedList = PROTECTED_PROCESS_NAMES.map((name) => `'${name}'`).join(", ");
  return `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$targetPid = ${pid}
$tree = $${tree ? "true" : "false"}
$expected = '${expected}'
$protected = @(${protectedList})
function Get-NormName([string]$n) {
  $n = $n.Trim().ToLowerInvariant()
  if ($n.EndsWith('.exe')) { $n = $n.Substring(0, $n.Length - 4) }
  return $n
}
$all = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, Name, CreationDate)
$byId = @{}
foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }
$target = $byId[$targetPid]
if (-not $target) { Write-Output '${KILL_MARKER}NOTFOUND'; exit 0 }
$name = Get-NormName $target.Name
if ($expected -and $name -ne $expected) { Write-Output ('${KILL_MARKER}MISMATCH|' + $target.Name); exit 0 }
if ($targetPid -le 4 -or $protected -contains $name) { Write-Output ('${KILL_MARKER}BLOCKED|' + $target.Name); exit 0 }
$chain = @()
$cur = [int]$PID
for ($i = 0; $i -lt 64 -and $byId.ContainsKey($cur); $i++) {
  $chain += $cur
  $next = [int]$byId[$cur].ParentProcessId
  if ($next -eq $cur) { break }
  $cur = $next
}
if ($chain -contains $targetPid) { Write-Output ('${KILL_MARKER}BLOCKED|' + $target.Name + ' (Lab SSH session)'); exit 0 }
$victims = New-Object System.Collections.Generic.List[int]
$victims.Add($targetPid)
if ($tree) {
  $queue = New-Object System.Collections.Generic.Queue[int]
  $queue.Enqueue($targetPid)
  while ($queue.Count -gt 0) {
    $parentId = $queue.Dequeue()
    $parent = $byId[$parentId]
    foreach ($p in $all) {
      $childId = [int]$p.ProcessId
      if ([int]$p.ParentProcessId -ne $parentId -or $childId -eq $parentId -or $victims.Contains($childId)) { continue }
      if ($parent.CreationDate -and $p.CreationDate -and $p.CreationDate -lt $parent.CreationDate) { continue }
      $victims.Add($childId)
      $queue.Enqueue($childId)
    }
  }
  foreach ($v in $victims) {
    $vName = Get-NormName $byId[$v].Name
    if ($v -le 4 -or $protected -contains $vName -or $chain -contains $v) {
      Write-Output ('${KILL_MARKER}BLOCKED|' + $byId[$v].Name + ' (child of ' + $target.Name + ')')
      exit 0
    }
  }
}
$ErrorActionPreference = 'Continue'
$killed = 0
$errors = @()
for ($i = $victims.Count - 1; $i -ge 0; $i--) {
  $v = $victims[$i]
  try {
    Stop-Process -Id $v -Force -ErrorAction Stop
    $killed++
  } catch {
    $out = & taskkill.exe /F /PID $v 2>&1
    if ($LASTEXITCODE -eq 0) { $killed++ } elseif (Get-Process -Id $v -ErrorAction SilentlyContinue) { $errors += ($byId[$v].Name + ': ' + ($out -join ' ')) }
  }
}
if (Get-Process -Id $targetPid -ErrorAction SilentlyContinue) {
  Write-Output ('${KILL_MARKER}FAILED|' + ($errors -join '; '))
} else {
  Write-Output ('${KILL_MARKER}OK|' + $killed)
}
`.trim();
}
