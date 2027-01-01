@echo off
setlocal EnableExtensions
title DarkHelpDesk Companion (DC2) Setup
echo DarkHelpDesk Companion (DC2)
echo This installs a visible Windows service so Lab can still reach this PC
echo if the DarkHelpDesk app is closed and Tailscale/ZeroTier are down.
echo.

net session >nul 2>&1
if errorlevel 1 (
  echo Requesting Administrator permission...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

set "SRC=%~dp0"
if not exist "%SRC%dhd-dc2.exe" (
  echo dhd-dc2.exe was not found next to this script.
  pause
  exit /b 1
)
if not exist "%SRC%dc2.json" (
  echo dc2.json was not found next to this script.
  pause
  exit /b 1
)

"%SRC%dhd-dc2.exe" install
set "ERR=%ERRORLEVEL%"
echo.
if not "%ERR%"=="0" (
  echo Install failed with code %ERR%.
  pause
  exit /b %ERR%
)
echo Install finished. The service DHDCompanionDC2 is visible in Services and Task Manager.
pause
exit /b 0
