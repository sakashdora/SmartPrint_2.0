@echo off
setlocal
cd /d "%~dp0" || exit /b 1
title PrintFlow Windows Print Connector
echo ============================================================
echo        PrintFlow Windows Shop Print Connector Launcher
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

if not exist "%LOCALAPPDATA%\PrintFlowConnector" (
    mkdir "%LOCALAPPDATA%\PrintFlowConnector"
)

echo Configuring background auto-start and keep-alive service...
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-connector-task.ps1" >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    set "STARTUP_VBS=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\PrintFlowConnector.vbs"
    (
      echo Set WshShell = CreateObject^("WScript.Shell"^)
      echo WshShell.CurrentDirectory = "%~dp0"
      echo WshShell.Run """%NODE_EXE%"" ""%~dp0connector\index.js""", 0, False
    ) > "%STARTUP_VBS%" 2>nul
)

echo Starting PrintFlow Connector in the background...
wscript.exe "%~dp0connector\silent-launcher.vbs"

powershell.exe -NoProfile -Command "$ok=$false; for($i=0;$i -lt 24;$i++){ foreach($p in 17650,17651,17652){ try{ $r=Invoke-RestMethod -Uri ('http://127.0.0.1:'+$p+'/status?printers=0') -Headers @{Origin='http://127.0.0.1'} -TimeoutSec 2 -ErrorAction Stop; if($r.app -eq 'printflow-connector'){ $ok=$true; break } } catch {} }; if($ok){ break }; Start-Sleep -Milliseconds 500 }; if(-not $ok){ exit 1 }" >nul 2>&1
if %ERRORLEVEL% EQU 0 (
    echo.
    echo ============================================================
    echo   PrintFlow Connector is RUNNING IN THE BACKGROUND!
    echo ============================================================
    echo   - You can safely close this window now.
    echo   - Your printers stay connected even if you close this
    echo     window or restart Windows.
    echo   - Log: %LOCALAPPDATA%\PrintFlowConnector\connector.log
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
