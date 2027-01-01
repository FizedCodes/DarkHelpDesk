@echo off
setlocal EnableExtensions
title Uninstall DarkHelpDesk Companion (DC2)
echo Uninstall DarkHelpDesk Companion (DC2)
echo This removes the scheduled task, keys, known_hosts pin, and config.
echo Existing ZeroTier and OpenSSH server settings are left unchanged.
echo.

net session >nul 2>&1
if errorlevel 1 (
  echo Requesting Administrator permission...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

set "PS1=%~dp0DC2-Uninstall.ps1"
if not exist "%PS1%" set "PS1=%ProgramData%\DarkHelpDesk-DC2\DC2-Uninstall.ps1"
if exist "%~dp0DC2-Uninstall.ps1" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0DC2-Uninstall.ps1"
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%"
)
echo Uninstall finished.
pause
exit /b 0
