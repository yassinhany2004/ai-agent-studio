@echo off
setlocal EnableExtensions
title AI Agent Studio - connect this computer
color 0B

rem ---------------------------------------------------------------------------
rem  AI Agent Studio - connect this computer.
rem
rem  Double-click this file. It keeps a private copy of Node in this user's
rem  profile, fetches the worker from the studio, and connects. No install, no
rem  admin rights, no terminal commands to type: the only thing it asks for is
rem  the pairing code from Settings - Devices.
rem
rem  The studio fills __AIAS_SERVER__ when it serves this file, so the address is
rem  already in it. If it is blank, the file was copied from somewhere else and
rem  it will ask for the address instead.
rem ---------------------------------------------------------------------------

set "AIAS_SERVER=__AIAS_SERVER__"
set "NODEVER=22.11.0"
set "WORKDIR=%LOCALAPPDATA%\AiasWorker"

echo ================================================
echo   AI Agent Studio - connect this computer
echo ================================================
echo.

if not "%AIAS_SERVER%"=="" goto :have_server
set /p AIAS_SERVER=Studio address (for example https://your-studio.onrender.com): 
:have_server
if "%AIAS_SERVER%"=="" goto :no_server
if "%AIAS_SERVER:~-1%"=="/" set "AIAS_SERVER=%AIAS_SERVER:~0,-1%"

if exist "%WORKDIR%" goto :have_dir
mkdir "%WORKDIR%" 2>nul
:have_dir
if exist "%WORKDIR%" goto :have_dir2
echo Could not create %WORKDIR%. Move this file to your Desktop and try again.
goto :fail
:have_dir2

set "ARCH=x64"
if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "ARCH=arm64"
set "NODE=%WORKDIR%\node\node-v%NODEVER%-win-%ARCH%\node.exe"
if exist "%NODE%" goto :have_node

echo Getting a private copy of Node, about 30 MB. This happens once.
set "ZIP=%WORKDIR%\node.zip"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -UseBasicParsing -Uri ('https://nodejs.org/dist/v%NODEVER%/node-v%NODEVER%-win-%ARCH%.zip') -OutFile '%ZIP%'; Expand-Archive -LiteralPath '%ZIP%' -DestinationPath '%WORKDIR%\node' -Force; Remove-Item -LiteralPath '%ZIP%' -Force -ErrorAction SilentlyContinue"
if exist "%NODE%" goto :have_node
echo.
echo Could not download Node. Check the internet connection, or install Node from
echo https://nodejs.org and run this file again.
goto :fail
:have_node

echo Getting the worker from %AIAS_SERVER% ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -UseBasicParsing -Uri '%AIAS_SERVER%/api/device/worker.mjs' -OutFile '%WORKDIR%\device-worker.mjs'; try { Invoke-WebRequest -UseBasicParsing -Uri '%AIAS_SERVER%/api/device/presence.ps1' -OutFile '%WORKDIR%\device-presence.ps1' } catch { }"
if exist "%WORKDIR%\device-worker.mjs" goto :have_worker
echo.
echo Could not download the worker. Is %AIAS_SERVER% the right address, and is it up?
goto :fail
:have_worker

echo.
echo Connecting. Keep this window open while you want the agent on this machine.
echo   - Pairing code: Settings - Devices in the studio.
echo   - Ctrl+C, or typing stop and pressing Enter, stops input immediately.
echo   - On Windows the tray icon and the hotkey come up with the worker.
echo.

"%NODE%" "%WORKDIR%\device-worker.mjs" --server "%AIAS_SERVER%"
set "EXITCODE=%ERRORLEVEL%"

echo.
if not "%EXITCODE%"=="0" echo The worker stopped with code %EXITCODE%. The message above says why.
echo Window stays open so you can read it. Close it when you are done.
pause
exit /b %EXITCODE%

:no_server
echo No studio address given, so there is nothing to connect to.
goto :fail

:fail
echo.
pause
exit /b 1
