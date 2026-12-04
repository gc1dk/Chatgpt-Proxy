@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 18 or newer is required. Install it from https://nodejs.org/
  pause
  exit /b 1
)

if not exist node_modules (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 goto :fail
)

if not exist .env (
  if exist .env.example copy /y .env.example .env >nul
)

echo.
echo Starting AI Gateway... open http://localhost:3000 when it is ready.
echo Press Ctrl+C to stop.
echo.
node server.js
if errorlevel 1 goto :fail
goto :eof

:fail
echo.
echo The gateway stopped with an error. Read the messages above.
pause
