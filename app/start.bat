@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 20+.
  pause
  exit /b 1
)
netstat -ano | findstr /C:":3880 " | findstr "LISTENING" >nul 2>nul
if not errorlevel 1 (
  start "" "http://127.0.0.1:3880"
  exit /b 0
)
start "" wscript.exe //nologo "%~dp0start-silent.vbs"
exit /b 0
