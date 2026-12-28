@echo off
setlocal
title DarkHelpDesk
cd /d "%~dp0\.."

if not exist ".env" (
  echo Creating .env from .env.example
  copy /Y ".env.example" ".env" >nul
)

if not exist "config\hosts.json" (
  echo Creating config\hosts.json from the example file
  if not exist "config" mkdir "config"
  copy /Y "config\hosts.example.json" "config\hosts.json" >nul
)

if not exist "config\dashboard.json" (
  echo Creating config\dashboard.json from the example file
  if not exist "config" mkdir "config"
  copy /Y "config\dashboard.example.json" "config\dashboard.json" >nul
)

if not exist "node_modules" (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 goto :fail
)

if not exist "dist\server\index.js" (
  echo Building DarkHelpDesk...
  call npm run build
  if errorlevel 1 goto :fail
)

echo Starting DarkHelpDesk...
node dist\server\index.js
goto :eof

:fail
echo DarkHelpDesk failed to start.
pause
exit /b 1
