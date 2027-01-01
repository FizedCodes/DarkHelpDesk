export type DeviceKind = "Laptop" | "Desktop" | "Unknown";

export interface BatteryStatus {
  present: boolean;
  percent: number | null;
  charging: boolean | null;
  pluggedIn: boolean | null;
  status: string | null;
}

export interface DeviceIdentity {
  kind: DeviceKind;
  chassisTypes: number[];
  battery: BatteryStatus;
  locked: boolean | null;
  lidClosed: boolean | null;
  displayOff: boolean | null;
  sampledAt: string;
}

export const DEVICE_JSON_MARKER = "DHD_DEVICE=";

export const DEVICE_QUERY_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$chassis = @()
try {
  $chassis = @(Get-CimInstance -ClassName Win32_SystemEnclosure -OperationTimeoutSec 5 | ForEach-Object { @($_.ChassisTypes) } | ForEach-Object { [int]$_ })
} catch {}
$batteries = @()
try { $batteries = @(Get-CimInstance -ClassName Win32_Battery -OperationTimeoutSec 5) } catch {}
$laptopChassis = @(8, 9, 10, 11, 12, 14, 18, 21, 30, 31, 32)
$desktopChassis = @(3, 4, 5, 6, 7, 13, 15, 16, 35, 36)
$kind = 'Unknown'
if ($chassis | Where-Object { $laptopChassis -contains $_ }) { $kind = 'Laptop' }
elseif ($batteries.Count -gt 0) { $kind = 'Laptop' }
elseif ($chassis | Where-Object { $desktopChassis -contains $_ }) { $kind = 'Desktop' }
elseif ($chassis.Count -gt 0) { $kind = 'Desktop' }
$battery = $batteries | Select-Object -First 1
$percent = $null
$charging = $null
$plugged = $null
$status = $null
if ($battery) {
  if ($null -ne $battery.EstimatedChargeRemaining) { $percent = [int]$battery.EstimatedChargeRemaining }
  $code = [int]$battery.BatteryStatus
  $status = [string]$battery.BatteryStatus
  $charging = ($code -eq 2 -or $code -eq 6 -or $code -eq 7 -or $code -eq 8 -or $code -eq 9)
  $plugged = ($code -eq 2 -or $charging)
  try {
    $power = Get-CimInstance -Namespace root\\wmi -ClassName BatteryStatus -OperationTimeoutSec 5 -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($power) {
      if ($null -ne $power.PowerOnline) { $plugged = [bool]$power.PowerOnline }
      if ($null -ne $power.Charging) { $charging = [bool]$power.Charging }
      if ($null -ne $power.RemainingCapacity -and $battery.DesignCapacity -gt 0 -and $null -eq $percent) {
        $percent = [int][math]::Round(($power.RemainingCapacity / [double]$battery.DesignCapacity) * 100)
      }
    }
  } catch {}
}
$locked = $null
try {
  $logonUi = @(Get-Process -Name LogonUI -ErrorAction SilentlyContinue)
  $locked = [bool]($logonUi.Count -gt 0)
} catch { $locked = $null }
$lidClosed = $null
$displayOff = $null
try {
  $mons = @(Get-CimInstance -ClassName Win32_DesktopMonitor -OperationTimeoutSec 5 -ErrorAction SilentlyContinue)
  if ($mons.Count -gt 0) {
    $off = @($mons | Where-Object { [int]$_.Availability -in 8,13,14,15 })
    if ($off.Count -eq $mons.Count) { $displayOff = $true }
    elseif (@($mons | Where-Object { -not $_.Availability -or [int]$_.Availability -eq 3 }).Count -gt 0) { $displayOff = $false }
  }
} catch {}
if ($kind -eq 'Laptop') {
  try {
    $lid = @(Get-CimInstance -Namespace root\\wmi -ClassName LidSwitchState -OperationTimeoutSec 5 -ErrorAction SilentlyContinue)
    if ($lid.Count -gt 0 -and $null -ne $lid[0].LidClosed) { $lidClosed = [bool]$lid[0].LidClosed }
  } catch {}
}
$payload = [pscustomobject]@{
  kind = $kind
  chassisTypes = $chassis
  battery = [pscustomobject]@{
    present = [bool]$battery
    percent = $percent
    charging = $charging
    pluggedIn = $plugged
    status = $status
  }
  locked = $locked
  lidClosed = $lidClosed
  displayOff = $displayOff
  sampledAt = (Get-Date).ToString('o')
}
Write-Output ('${DEVICE_JSON_MARKER}' + ($payload | ConvertTo-Json -Compress -Depth 4))
`.trim();

export function parseDeviceOutput(stdout: string): DeviceIdentity {
  const line = stdout
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.startsWith(DEVICE_JSON_MARKER));
  if (!line) throw new Error("Device query returned no data");
  const parsed = JSON.parse(line.slice(DEVICE_JSON_MARKER.length)) as Partial<DeviceIdentity> & {
    battery?: Partial<BatteryStatus>;
  };
  const kind: DeviceKind = parsed.kind === "Laptop" || parsed.kind === "Desktop" ? parsed.kind : "Unknown";
  return {
    kind,
    chassisTypes: Array.isArray(parsed.chassisTypes) ? parsed.chassisTypes.map((value) => Number(value)).filter((value) => Number.isFinite(value)) : [],
    battery: {
      present: Boolean(parsed.battery?.present),
      percent: numberOrNull(parsed.battery?.percent),
      charging: boolOrNull(parsed.battery?.charging),
      pluggedIn: boolOrNull(parsed.battery?.pluggedIn),
      status: typeof parsed.battery?.status === "string" ? parsed.battery.status : null,
    },
    locked: boolOrNull(parsed.locked),
    lidClosed: boolOrNull(parsed.lidClosed),
    displayOff: boolOrNull(parsed.displayOff),
    sampledAt: typeof parsed.sampledAt === "string" ? parsed.sampledAt : new Date().toISOString(),
  };
}

export function classifyChassis(chassisTypes: number[], batteryPresent: boolean): DeviceKind {
  const laptop = new Set([8, 9, 10, 11, 12, 14, 18, 21, 30, 31, 32]);
  const desktop = new Set([3, 4, 5, 6, 7, 13, 15, 16, 35, 36]);
  if (chassisTypes.some((value) => laptop.has(value)) || batteryPresent) return "Laptop";
  if (chassisTypes.some((value) => desktop.has(value)) || chassisTypes.length > 0) return "Desktop";
  return "Unknown";
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function boolOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** Dormant LockApp.exe alone is not a lock. Prefer LogonUI or a real session lock flag. */
export function sessionLockedFromSignals(signals: {
  logonUI?: boolean;
  lockApp?: boolean;
  sessionLocked?: boolean | null;
}): boolean {
  if (signals.sessionLocked === true) return true;
  if (signals.sessionLocked === false) return false;
  return Boolean(signals.logonUI);
}
