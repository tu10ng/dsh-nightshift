@echo off
setlocal
cd /d "%~dp0"
if "%~1"=="" exit /b 2
if not exist "%~1\settings.cmd" exit /b 2
if not exist "%~1\bundled\release.json" exit /b 2
if exist settings.cmd (
  fc /b "%~1\settings.cmd" settings.cmd >nul || exit /b 2
) else (
  copy /b "%~1\settings.cmd" settings.cmd >nul || exit /b 2
)
set "NIGHTWATCH_UPGRADE_FROM=%~f1"
call start.cmd
exit /b %errorlevel%
