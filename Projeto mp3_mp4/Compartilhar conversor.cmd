@echo off
cd /d "%~dp0"
npm run pc:start
if errorlevel 1 (
  pause
  exit /b 1
)
npm run pc:share
if errorlevel 1 pause
