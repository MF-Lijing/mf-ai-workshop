@echo off
chcp 936 >nul 2>&1
setlocal
cd /d "%~dp0"

echo ============================================
echo  校准力·铭方AI - 拉取意向统计
echo ============================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [X] Node.js not found. Install Node.js 18 or newer first.
  pause
  exit /b 1
)

if not exist "keys\private.pem" (
  echo [X] Missing private key: keys\private.pem
  pause
  exit /b 1
)

if not exist "tools\pull_report.mjs" (
  echo [X] Missing tools\pull_report.mjs
  pause
  exit /b 1
)

echo [1/2] Pulling from Cloudflare D1, decrypting and scoring...
node tools\pull_report.mjs
if errorlevel 1 (
  echo.
  echo [X] Pull failed. See the error above.
  pause
  exit /b 1
)

echo.
echo [2/2] Opening the report...
powershell -NoProfile -Command "Get-ChildItem 'data\*.html' | Sort-Object LastWriteTime -Descending | Select-Object -First 1 | ForEach-Object { Start-Process $_.FullName }"

echo.
echo Done. Report and detail files are in the data folder.
pause
