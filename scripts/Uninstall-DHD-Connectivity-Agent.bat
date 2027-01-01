@echo off
setlocal EnableExtensions
title Uninstall DHD Connectivity Agent
echo Uninstall DHD Connectivity Agent
echo This stops and deletes the service, then removes the agent files and keys.
echo Existing ZeroTier, Tailscale, and OpenSSH server settings are left unchanged.
echo.

net session >nul 2>&1
if errorlevel 1 (
  echo Requesting Administrator permission...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

set "PS1=%~dp0Uninstall-Agent.ps1"
if not exist "%PS1%" set "PS1=%ProgramData%\DarkHelpDesk\ConnectivityAgent\Uninstall-Agent.ps1"
if exist "%PS1%" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%"
) else (
  echo Uninstall-Agent.ps1 was not found.
  pause
  exit /b 1
)
echo Uninstall finished.
pause
exit /b 0
