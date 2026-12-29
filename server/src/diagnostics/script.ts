export const DIAGNOSTIC_SCRIPT = `
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
function Write-Section([string]$Title) {
  Write-Output ""
  Write-Output ("===== " + $Title + " =====")
}

Write-Section "OS / Hardware"
try {
  Get-CimInstance -ClassName Win32_OperatingSystem -OperationTimeoutSec 5 |
    Select-Object Caption, Version, BuildNumber, OSArchitecture, InstallDate, LastBootUpTime, TotalVisibleMemorySize, FreePhysicalMemory |
    Format-List | Out-String -Width 200 | Write-Output
  Get-CimInstance -ClassName Win32_ComputerSystem -OperationTimeoutSec 5 |
    Select-Object Manufacturer, Model, SystemType, TotalPhysicalMemory, UserName |
    Format-List | Out-String -Width 200 | Write-Output
  Get-CimInstance -ClassName Win32_Processor -OperationTimeoutSec 5 |
    Select-Object Name, NumberOfCores, NumberOfLogicalProcessors, MaxClockSpeed, LoadPercentage |
    Format-List | Out-String -Width 200 | Write-Output
  Get-CimInstance -ClassName Win32_BIOS -OperationTimeoutSec 5 |
    Select-Object Manufacturer, SMBIOSBIOSVersion, ReleaseDate |
    Format-List | Out-String -Width 200 | Write-Output
} catch {
  Write-Output ("OS/Hardware query failed: " + $_.Exception.Message)
}

Write-Section "Uptime"
try {
  $os = Get-CimInstance -ClassName Win32_OperatingSystem -OperationTimeoutSec 5
  $boot = $os.LastBootUpTime
  $uptime = (Get-Date) - $boot
  Write-Output ("Last boot: " + $boot)
  Write-Output ("Uptime: {0}d {1}h {2}m {3}s" -f $uptime.Days, $uptime.Hours, $uptime.Minutes, $uptime.Seconds)
} catch {
  Write-Output ("Uptime query failed: " + $_.Exception.Message)
}

Write-Section "CPU / RAM / Disk"
try {
  $cpu = Get-CimInstance -ClassName Win32_Processor -OperationTimeoutSec 5 | Measure-Object -Property LoadPercentage -Average
  Write-Output ("CPU load average: " + [int]$cpu.Average + "%")
  $os = Get-CimInstance -ClassName Win32_OperatingSystem -OperationTimeoutSec 5
  $totalMb = [math]::Round($os.TotalVisibleMemorySize / 1024, 1)
  $freeMb = [math]::Round($os.FreePhysicalMemory / 1024, 1)
  $usedMb = [math]::Round($totalMb - $freeMb, 1)
  Write-Output ("RAM: used {0} MB / {1} MB (free {2} MB)" -f $usedMb, $totalMb, $freeMb)
  Get-CimInstance -ClassName Win32_LogicalDisk -Filter "DriveType=3" -OperationTimeoutSec 5 | ForEach-Object {
    $sizeGb = if ($_.Size) { [math]::Round($_.Size / 1GB, 2) } else { 0 }
    $freeGb = if ($_.FreeSpace) { [math]::Round($_.FreeSpace / 1GB, 2) } else { 0 }
    $usedPct = if ($_.Size) { [math]::Round((($_.Size - $_.FreeSpace) / $_.Size) * 100, 1) } else { 0 }
    Write-Output ("Disk {0} {1} GB free / {2} GB total ({3}% used) FS={4}" -f $_.DeviceID, $freeGb, $sizeGb, $usedPct, $_.FileSystem)
  }
} catch {
  Write-Output ("Resource query failed: " + $_.Exception.Message)
}

Write-Section "GPU / Driver"
try {
  Get-CimInstance -ClassName Win32_VideoController -OperationTimeoutSec 5 |
    Select-Object Name, DriverVersion, DriverDate, Status, AdapterRAM, VideoModeDescription |
    Format-List | Out-String -Width 200 | Write-Output
} catch {
  Write-Output ("GPU query failed: " + $_.Exception.Message)
}

Write-Section "Top Processes by CPU"
try {
  Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 Name, Id, CPU, WorkingSet64 |
    Format-Table -AutoSize | Out-String -Width 200 | Write-Output
} catch {
  Write-Output ("Process CPU query failed: " + $_.Exception.Message)
}

Write-Section "Top Processes by Memory"
try {
  Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 12 Name, Id, WorkingSet64, CPU |
    Format-Table -AutoSize | Out-String -Width 200 | Write-Output
} catch {
  Write-Output ("Process memory query failed: " + $_.Exception.Message)
}

Write-Section "System Event Log (Critical/Error, last 48h)"
try {
  $events = Get-WinEvent -FilterHashtable @{ LogName = 'System'; Level = 1,2; StartTime = (Get-Date).AddHours(-48) } -MaxEvents 40 -ErrorAction SilentlyContinue
  if (-not $events) {
    Write-Output "No Critical/Error System events in the last 48 hours."
  } else {
    $events | ForEach-Object {
      Write-Output ("[{0}] {1} Id={2} {3}" -f $_.TimeCreated, $_.LevelDisplayName, $_.Id, $_.ProviderName)
      $msg = ($_.Message -replace '\\s+', ' ').Trim()
      if ($msg.Length -gt 300) { $msg = $msg.Substring(0, 300) + "..." }
      Write-Output ("  " + $msg)
    }
  }
} catch {
  Write-Output ("System event log query failed: " + $_.Exception.Message)
}

Write-Section "Application Event Log (Critical/Error, last 48h)"
try {
  $events = Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Level = 1,2; StartTime = (Get-Date).AddHours(-48) } -MaxEvents 40 -ErrorAction SilentlyContinue
  if (-not $events) {
    Write-Output "No Critical/Error Application events in the last 48 hours."
  } else {
    $events | ForEach-Object {
      Write-Output ("[{0}] {1} Id={2} {3}" -f $_.TimeCreated, $_.LevelDisplayName, $_.Id, $_.ProviderName)
      $msg = ($_.Message -replace '\\s+', ' ').Trim()
      if ($msg.Length -gt 300) { $msg = $msg.Substring(0, 300) + "..." }
      Write-Output ("  " + $msg)
    }
  }
} catch {
  Write-Output ("Application event log query failed: " + $_.Exception.Message)
}

Write-Section "Network / ZeroTier"
try {
  Get-NetAdapter | Select-Object Name, InterfaceDescription, Status, MacAddress, LinkSpeed |
    Format-Table -AutoSize | Out-String -Width 200 | Write-Output
  Get-NetIPAddress -AddressFamily IPv4 | Select-Object InterfaceAlias, IPAddress, PrefixLength |
    Format-Table -AutoSize | Out-String -Width 200 | Write-Output
  Get-Service | Where-Object { $_.Name -like '*ZeroTier*' -or $_.DisplayName -like '*ZeroTier*' } |
    Select-Object Name, DisplayName, Status, StartType |
    Format-Table -AutoSize | Out-String -Width 200 | Write-Output
  Get-NetRoute -AddressFamily IPv4 | Where-Object { $_.DestinationPrefix -like '10.241.*' -or $_.NextHop -like '10.241.*' } |
    Select-Object DestinationPrefix, NextHop, InterfaceAlias, RouteMetric |
    Format-Table -AutoSize | Out-String -Width 200 | Write-Output
} catch {
  Write-Output ("Network query failed: " + $_.Exception.Message)
}

Write-Section "Audio / Device Errors"
try {
  Get-Service -Name Audiosrv, AudioEndpointBuilder -ErrorAction SilentlyContinue |
    Select-Object Name, Status, StartType |
    Format-Table -AutoSize | Out-String -Width 200 | Write-Output
  $bad = Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object { $_.Status -ne 'OK' -and $_.Present }
  if (-not $bad) {
    Write-Output "No present PnP devices reporting a non-OK status."
  } else {
    $bad | Select-Object Status, Class, FriendlyName, InstanceId |
      Format-Table -AutoSize | Out-String -Width 220 | Write-Output
  }
} catch {
  Write-Output ("Audio/device query failed: " + $_.Exception.Message)
}

Write-Output ""
Write-Output "Silent diagnostic suite completed. No files were written on this PC."
`.trim();
