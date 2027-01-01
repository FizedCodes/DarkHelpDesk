@echo off
setlocal EnableExtensions
title Uninstall DarkHelpDesk Companion (DC2)
echo Uninstall DarkHelpDesk Companion (DC2)
echo This removes the DHDCompanionDC2 service, watchdog task, keys, and files.
echo.

net session >nul 2>&1
if errorlevel 1 (
  echo Requesting Administrator permission...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

set "EXE=%ProgramFiles%\DarkHelpDesk Companion DC2\dhd-dc2.exe"
if exist "%~dp0dhd-dc2.exe" set "EXE=%~dp0dhd-dc2.exe"
if exist "%EXE%" (
  "%EXE%" uninstall
) else (
  echo Companion executable not found. Removing service and task if they remain.
  sc.exe stop DHDCompanionDC2 >nul 2>&1
  sc.exe delete DHDCompanionDC2 >nul 2>&1
  schtasks.exe /Delete /F /TN "DarkHelpDesk Companion DC2 Watchdog" >nul 2>&1
  rmdir /S /Q "%ProgramFiles%\DarkHelpDesk Companion DC2" >nul 2>&1
)
echo Uninstall finished.
pause
exit /b 0
