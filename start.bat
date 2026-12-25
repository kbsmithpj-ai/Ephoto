@echo off
rem Double-click this on Windows to start Ephoto. The first run sets up a private copy of what it needs in .venv.
setlocal EnableExtensions DisableDelayedExpansion
title Ephoto
chcp 65001 >nul 2>&1
pushd "%~dp0" || goto badfolder
set "PYTHONHOME="
set "PYTHONPATH="
set "PYTHONUTF8=1"
set "VPY=%CD%\.venv\Scripts\python.exe"
set "STAMP=%CD%\.venv\.ephoto-installed"
set "LOG=%CD%\.venv\install.log"
set "TOOLS=%CD%\.tools"
set "RANGE=import sys,venv,ensurepip; sys.exit(not (3,10) <= sys.version_info[:2] <= (3,13) or sys.maxsize < 2**32)"

if not exist "requirements.txt" goto badfolder
if not exist "server\ephoto\__main__.py" goto badfolder

if not exist "%VPY%" goto setup
"%VPY%" -c "import sys" >nul 2>&1 || goto setup
if not exist "%STAMP%" goto packages
fc /b "requirements.txt" "%STAMP%" >nul 2>&1 && goto run
echo Updating Ephoto's parts...
goto packages

:setup
echo Setting up Ephoto. This happens once, downloads about 150 MB and takes a few minutes.
if exist ".venv" rmdir /s /q ".venv"
if exist ".venv" goto cantreplace
where py >nul 2>&1 || goto trypath
for %%V in (3.13 3.12 3.11 3.10) do (
  if not exist ".venv\Scripts\python.exe" py -%%V -c "%RANGE%" >nul 2>&1 && py -%%V -m venv ".venv" >nul 2>&1
)
if exist "%VPY%" goto packages
:trypath
python -c "%RANGE%" >nul 2>&1 || goto useuv
python -m venv ".venv" >nul 2>&1
if exist "%VPY%" goto packages

:useuv
if exist ".venv" rmdir /s /q ".venv"
set "UV=%TOOLS%\uv.exe"
if exist "%UV%" goto haveuv
echo   Python isn't on this computer yet, so Ephoto is getting its own copy (astral.sh/uv)...
if not exist "%TOOLS%" mkdir "%TOOLS%"
>"%TOOLS%\.gitignore" echo *
set "UV_UNMANAGED_INSTALL=%TOOLS%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = 'Tls12'; irm https://astral.sh/uv/install.ps1 | iex" >nul 2>&1
if not exist "%UV%" goto nopython
:haveuv
set "UV_PYTHON_INSTALL_DIR=%TOOLS%\python"
set "UV_PYTHON_PREFERENCE=only-managed"
"%UV%" venv --quiet --seed --python 3.13 ".venv"
if not exist "%VPY%" goto nopython

:packages
echo   Downloading and installing. You can leave this window open and do something else.
"%VPY%" -m pip install --disable-pip-version-check --no-input --only-binary :all: --prefer-binary --log "%LOG%" -r requirements.txt
if errorlevel 1 goto badinstall
copy /y "requirements.txt" "%STAMP%" >nul || goto badinstall
echo Ready.

:run
cd server
"%VPY%" -m ephoto %*
set "CODE=%ERRORLEVEL%"
popd
if "%CODE%"=="0" exit /b 0
if "%CODE%"=="-1073741510" exit /b 0
echo.
pause
exit /b %CODE%

:badfolder
echo.
echo Some of Ephoto's files are missing next to this one.
echo If you opened a .zip file, right-click it, choose Extract All, then start Ephoto from the extracted folder.
goto stop
:cantreplace
echo.
echo The .venv folder can't be replaced. Close other Ephoto windows, delete that folder, then start Ephoto again.
goto stop
:nopython
echo.
echo Ephoto needs Python 3.13 and couldn't get it by itself. Is this computer online?
echo You can also install Python 3.13 from https://www.python.org/downloads/ and start Ephoto again.
goto stop
:badinstall
echo.
echo Installing Ephoto's parts didn't finish. Check the internet connection and that about 1 GB of disk is free,
echo then start Ephoto again: it carries on from here.
echo Details: "%LOG%"
:stop
echo.
pause
exit /b 1
