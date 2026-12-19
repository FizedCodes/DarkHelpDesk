import { normalizeProcessName, PROTECTED_PROCESS_NAMES } from "./guard.js";

export const PROCESS_JSON_MARKER = "DHD_PROCESSES=";
export const KILL_MARKER = "DHD_KILL=";

/**
 * Read-only snapshot run directly in the SSH session (never on the friend's
 * desktop, so it cannot open a window). CPU and I/O are deltas between two
 * Win32_Process samples about one second apart, normalized by logical core
 * count like Task Manager. The one-second gap is spent sampling the GPU Engine
 * counters; if they are missing (or the counter names are localized) it falls
 * back to the WMI GPU class, then to "no GPU data".
 */
export const PROCESS_QUERY_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
try { (Get-Process -Id $PID).PriorityClass = 'BelowNormal' } catch {}
$cores = [Environment]::ProcessorCount
if (-not $cores -or $cores -lt 1) { $cores = 1 }
$props = 'ProcessId','ParentProcessId','Name','ExecutablePath','KernelModeTime','UserModeTime','WorkingSetSize','ReadTransferCount','WriteTransferCount','OtherTransferCount','SessionId'
$sw = [Diagnostics.Stopwatch]::StartNew()
$first = @{}
foreach ($p in @(Get-CimInstance -ClassName Win32_Process -Property $props)) { $first[[int]$p.ProcessId] = $p }
$t1 = $sw.Elapsed.TotalMilliseconds / 2
$gpu = @{}
$gpuAvailable = $false
$samples = $null
try {
  $samples = (Get-Counter -Counter '\\GPU Engine(*)\\Utilization Percentage' -SampleInterval 1 -MaxSamples 1 -ErrorAction Stop).CounterSamples
  if ($samples) { $gpuAvailable = $true }
} catch { $samples = $null }
if (-not $gpuAvailable) {
  try {
    $samples = @(Get-CimInstance -ClassName Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction Stop | ForEach-Object {
      [pscustomobject]@{ InstanceName = [string]$_.Name; CookedValue = [double]$_.UtilizationPercentage }
    })
    if ($samples.Count -gt 0) { $gpuAvailable = $true }
  } catch { $samples = $null }
}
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
$second = @(Get-CimInstance -ClassName Win32_Process -Property $props)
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
