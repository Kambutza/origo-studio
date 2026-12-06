@echo off
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Fuer ORIGO mit KI wird Node.js 22 oder neuer benoetigt.
  pause
  exit /b 1
)
rem ORIGO wird in Microsoft Edge geoeffnet. Ohne Edge wird der Standardbrowser genutzt.
set "EDGE="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined EDGE if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "EDGE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not defined EDGE if exist "%LocalAppData%\Microsoft\Edge\Application\msedge.exe" set "EDGE=%LocalAppData%\Microsoft\Edge\Application\msedge.exe"
echo ORIGO Studio mit lokaler KI wird gestartet ...
if not defined EDGE goto standard
echo Browser: Microsoft Edge
node.exe "origo-ki.cjs" --open --browser "%EDGE%"
goto ende
:standard
echo Microsoft Edge wurde nicht gefunden, ORIGO oeffnet im Standardbrowser.
node.exe "origo-ki.cjs" --open
:ende
if errorlevel 1 pause
