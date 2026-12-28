@echo off
rem Starts the Handy-Copilot bridge. Works from any directory: paths are
rem resolved relative to this file. On first use it installs dependencies,
rem builds the project and creates .env with a generated API key.
rem The portable ZIP ships node.exe, dependencies and build next to this file.
rem cmd looks in the current directory before PATH, so that node.exe is used
rem and nothing has to be installed.
setlocal
title Handy-Copilot Bridge
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js was not found on PATH. Install Node.js 22.18 or later.
  goto :failed
)

if not exist "node_modules\@microsoft\copilot-sdk\package.json" (
  echo Installing dependencies...
  call npm ci --no-audit --no-fund
  if errorlevel 1 goto :failed
)

if not exist "dist\index.js" (
  echo Building...
  call npm run build
  if errorlevel 1 goto :failed
)

if not exist ".env" (
  node dist\index.js init
  if errorlevel 1 goto :failed
  echo.
)

node dist\index.js %*
set "EXITCODE=%ERRORLEVEL%"
if "%EXITCODE%"=="0" exit /b 0
goto :report

:failed
set "EXITCODE=1"

:report
echo.
echo The bridge stopped with exit code %EXITCODE%. See the messages above.
rem Keep the window open when it was opened just for this script (double-click or shortcut).
setlocal EnableDelayedExpansion
set "LAUNCHER=!CMDCMDLINE!"
if not "!LAUNCHER:/c=!"=="!LAUNCHER!" pause
endlocal
exit /b %EXITCODE%
