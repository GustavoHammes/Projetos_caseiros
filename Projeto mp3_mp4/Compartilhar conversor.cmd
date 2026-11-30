@echo off
cd /d "%~dp0"
npm run pc:start
if errorlevel 1 (
  pause
  exit /b 1
)
npm run pc:share
if errorlevel 1 (
  pause
  exit /b 1
)
echo.
echo Link privado copiado. Abra o WhatsApp, Instagram ou outra conversa e aperte Ctrl+V para colar e enviar.
pause
