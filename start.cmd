@echo off
setlocal
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 or newer is required. Install it from https://nodejs.org and run this file again.
  pause
  exit /b 1
)
cd /d "%~dp0"
set "VIDBRIDGE_OPEN=1"
node server.js
echo.
echo VidBridge stopped.
pause
