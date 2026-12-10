@echo off
setlocal
cd /d "%~dp0" || exit /b 1
title SmartPrint Windows Print Connector
echo ============================================================
echo        SmartPrint Windows Shop Print Connector Launcher      
echo ============================================================
echo.

set "NODE_EXE="
where node >nul 2>nul && set "NODE_EXE=node"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE_EXE (
    echo [Error] Node.js is not found on this PC.
    echo Please install Node.js LTS from https://nodejs.org and re-run.
    pause
    exit /b 1
)

if not exist "%LOCALAPPDATA%\SmartPrintConnector" (
    mkdir "%LOCALAPPDATA%\SmartPrintConnector"
)

echo Configuring background auto-start and keep-alive service...
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-connector-task.ps1" >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    set "STARTUP_VBS=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\SmartPrintConnector.vbs"
    (
      echo Set WshShell = CreateObject^("WScript.Shell"^)
      echo WshShell.CurrentDirectory = "%~dp0"
      echo WshShell.Run """%NODE_EXE%"" ""%~dp0connector\index.js""", 0, False
    ) > "%STARTUP_VBS%" 2>nul
)

echo Starting SmartPrint Connector in the background...
wscript.exe "%~dp0connector\silent-launcher.vbs"

powershell.exe -NoProfile -Command "$ok=$false; for($i=0;$i -lt 16;$i++){ try{ $r=Invoke-WebRequest -Uri 'http://127.0.0.1:17631/status?printers=0' -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop; if($r.StatusCode -eq 200){ $ok=$true; break } } catch {}; Start-Sleep -Milliseconds 500 }; if(-not $ok){ exit 1 }" >nul 2>&1
if %ERRORLEVEL% EQU 0 (
    echo.
    echo ============================================================
    echo   SmartPrint Connector is RUNNING IN THE BACKGROUND!
    echo ============================================================
    echo   - You can safely close this window now.
    echo   - Your printers stay connected even if you close this
    echo     window or restart Windows.
    echo   - Log: %LOCALAPPDATA%\SmartPrintConnector\connector.log
    echo ============================================================
    echo.
    timeout /t 4 >nul 2>&1
    exit /b 0
)

echo.
echo [Notice] Background service could not be confirmed yet.
echo Starting in visible mode so you can check any error details...
"%NODE_EXE%" "%~dp0connector\index.js"
if %ERRORLEVEL% NEQ 0 (
    echo.
    echo [Notice] Connector exited with code %ERRORLEVEL%.
    pause
)
