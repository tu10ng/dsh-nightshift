@echo off
setlocal
cd /d "%~dp0"
if exist settings.cmd call settings.cmd
if not defined NIGHTWATCH_MANAGEMENT_PORT set NIGHTWATCH_MANAGEMENT_PORT=3192
echo Nightshift console: http://127.0.0.1:%NIGHTWATCH_MANAGEMENT_PORT%/
node manager\index.mjs
if errorlevel 1 exit /b 1
