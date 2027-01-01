@echo off
for /f "tokens=5" %%a in ('netstat -ano ^| findstr /C:":3880 " ^| findstr "LISTENING"') do (
  taskkill /F /T /PID %%a >nul 2>nul
)
echo Novel Studio background server stopped.
timeout /t 2 /nobreak >nul
