@echo off
setlocal EnableExtensions
title DarkHelpDesk Companion (DC2) Setup
echo DarkHelpDesk Companion (DC2)
echo This keeps Lab reachable if the dashboard is closed and Tailscale/ZeroTier are down.
echo It uses the built-in OpenSSH client and a visible Scheduled Task.
echo.

net session >nul 2>&1
if errorlevel 1 (
  echo Requesting Administrator permission...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

set "SRC=%~dp0"
if exist "%SRC%Setup-Target-PC.ps1" (
  echo Ensuring existing DarkHelpDesk OpenSSH and ZeroTier setup...
  powershell -NoProfile -ExecutionPolicy Bypass -File "%SRC%Setup-Target-PC.ps1"
)

if not exist "%SRC%DC2-Install.ps1" (
  echo DC2-Install.ps1 was not found next to this script.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%SRC%DC2-Install.ps1"
set "ERR=%ERRORLEVEL%"
echo.
if not "%ERR%"=="0" (
  echo Install failed with code %ERR%.
  pause
  exit /b %ERR%
)
echo Install finished. The task DarkHelpDesk Companion (DC2) is visible in Task Scheduler.
pause
exit /b 0
