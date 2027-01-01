@echo off
setlocal EnableExtensions
title DHD Connectivity Agent Setup
echo DHD Connectivity Agent
echo This installs a Windows service that keeps Lab reachable over the mesh
echo and a warm IPv6 reverse-SSH tunnel. It also enables OpenSSH Server if needed.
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

if not exist "%SRC%Install-Agent.ps1" (
  echo Install-Agent.ps1 was not found next to this script.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%SRC%Install-Agent.ps1"
set "ERR=%ERRORLEVEL%"
echo.
if not "%ERR%"=="0" (
  echo Install failed with code %ERR%.
  pause
  exit /b %ERR%
)
echo Install finished. Service DHD Connectivity Agent starts at boot.
pause
exit /b 0
