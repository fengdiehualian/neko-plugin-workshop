@echo off
rem N.E.K.O. Plugin Workshop launcher (console auto-hides)
rem lock branch: if a live studio is serving, just open a window to it;
rem              if the lock is stale (service dead), clear it and start fresh.
rem              The lock file holds the browser the studio opened its window with.
rem              Empty lock, or a browser that is no longer there: open the workshop page
rem              in the default browser instead. The studio then runs in a browser tab,
rem              which is the same rule start.sh follows.
chcp 65001 >nul
title N.E.K.O. Workshop
set "PATH=%~dp0_py;%PATH%"
set "PYTHONPATH=%~dp0_site"

rem ---- Guard 1: running from a temp/zip-extract location ----
rem When users double-click start.cmd INSIDE a zip, archive tools extract only
rem small files to a temp folder; the 86MB bun.exe and the rest of the runtime
rem are missing there, and a temp folder gets wiped on reboot.
rem Detection is done by removing every "\Temp\" from the path and comparing:
rem the line this replaces (`echo %~dp0 | findstr /I /C:"\Temp\"`) never matched
rem anything, because findstr reads the trailing \" as an escaped quote and
rem searches for \Temp" instead (measured 2026-12-06).
set "HERE=%~dp0"
set "HERE_NOTEMP=%HERE:\Temp\=%"
if /I not "%HERE%"=="%HERE_NOTEMP%" goto :badlocation

rem ---- Guard 2: the runtime the workshop starts with must be present ----
rem It starts on its own bun and on the bundled ZCode base (_zcode\node.exe).
rem The OpenCode engine (_engine\opencode-cli.exe) is optional and NOT
rem required here: since v1.2.89 the installer puts it in when it is
rem missing, but the default base is still the bundled ZCode.
rem _bin, _py and _site come from NEKO-runtimes-win-x64.zip, which is
rem inside the installer since v1.2.89 - so "missing" means the install
rem did not finish.
set "MISSING="
if not exist "%~dp0_bin\bun.exe" set "MISSING=_bin\bun.exe"
if not exist "%~dp0_zcode\node.exe" set "MISSING=_zcode\node.exe"
if not exist "%~dp0wb-studio.mjs" set "MISSING=wb-studio.mjs"
if defined MISSING goto :noruntime

rem bun must really run: "start /min" below gives no visible error, so a bun.exe
rem that is present but broken (blocked, half-written) would just flash and die.
"%~dp0_bin\bun.exe" --version >nul 2>&1
if errorlevel 1 goto :bunbroken
goto :main

:badlocation
echo.
echo  ============================================================
echo   [!] You are running this from a TEMPORARY folder.
echo   Please EXTRACT THE WHOLE ZIP first (right-click the zip,
echo   choose "Extract All"), then run start.cmd inside the
echo   extracted folder. Do not double-click files inside the zip.
echo  ============================================================
echo.
pause
exit /b 1

:noruntime
echo.
echo  ============================================================
echo   [!] Workshop file missing: %MISSING%
echo   The workshop cannot start without it. Common causes:
echo   Cause 1: first install - run N.E.K.O.PluginWorkshop-Setup.exe
echo            again; it adds the runtime (_bin, _py, _site)
echo            by itself (no network needed since v1.2.89).
echo   Cause 2: you double-clicked inside the zip - extract the
echo            whole zip to a real folder first, then run start.cmd.
echo   Cause 3: antivirus removed it - restore/allow it in your
echo            antivirus, then run the installer again.
echo  ============================================================
echo.
pause
exit /b 1

:bunbroken
echo.
echo  ============================================================
echo   [!] _bin\bun.exe is present but cannot run (exit code %ERRORLEVEL%).
echo   Run N.E.K.O.PluginWorkshop-Setup.exe again to replace it.
echo   If antivirus quarantined it, restore it and add the workshop
echo   folder to the allowlist first.
echo  ============================================================
echo.
pause
exit /b 1

:main
rem The PowerShell line below always exits 0 when the studio answers: the lock is kept and
rem no second studio is started. It exits 1 only when nothing answers on port 5099, which
rem is the stale-lock case handled underneath.
if exist "%~dp0runtime\studio.lock" (
  powershell -NoProfile -Command "$alive=$false;try{Invoke-WebRequest -Uri 'http://127.0.0.1:5099/api/health' -UseBasicParsing -TimeoutSec 2|Out-Null;$alive=$true}catch{};if($alive){$c=Get-Content '%~dp0runtime\studio.lock' -Raw;$exe='';if($c){$c=$c.Trim();if($c -and (Test-Path $c)){$exe=$c}};if($exe){Start-Process $exe -ArgumentList ('--user-data-dir=\"'+$env:LOCALAPPDATA+'\Programs\NEKOWorkshop\runtime\edge-profile\"','--app=http://127.0.0.1:5099','--window-size=1200,860','--no-first-run')}else{try{Start-Process 'http://127.0.0.1:5099'}catch{}};exit 0};exit 1"
  if errorlevel 1 (
    rem stale lock: studio dead, clear and start a fresh one
    del /q "%~dp0runtime\studio.lock" >nul 2>&1
  ) else (
    exit /b
  )
)
start /min "" "%~dp0_bin\bun.exe" "%~dp0wb-studio.mjs"
exit /b
