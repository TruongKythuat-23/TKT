@echo off
chcp 65001 >nul
setlocal EnableExtensions
set "ROOT=%~dp0.."
set "SERVER=%ROOT%\backend\design_server.py"
set "REQ=%ROOT%\backend\design\requirements.txt"
set "PYTHONIOENCODING=utf-8"
set "PIP_DISABLE_PIP_VERSION_CHECK=1"

echo ============================================================
echo  DiemdanhTKT - Design Backend (Adobe Illustrator)
echo ============================================================

rem 1) Tim Python 3.10+ co san (venv cua repo -> py launcher -> PATH).
set "PYEXE="
for %%P in ("%ROOT%\.venv\Scripts\python.exe" "%ROOT%\.venv\python.exe") do (
    if not defined PYEXE (
        if exist "%%~P" (
            "%%~P" -c "import sys; assert sys.version_info >= (3, 10)" >nul 2>nul
            if not errorlevel 1 set "PYEXE=%%~P"
        )
    )
)
if not defined PYEXE (
    where py >nul 2>nul
    if not errorlevel 1 (
        py -3 -c "import sys; assert sys.version_info >= (3, 10)" >nul 2>nul
        if not errorlevel 1 set "PYEXE=py -3"
    )
)
if not defined PYEXE (
    python -c "import sys; assert sys.version_info >= (3, 10)" >nul 2>nul
    if not errorlevel 1 set "PYEXE=python"
)

rem 2) Chua co Python 3.10+ thi tu tai va cai dat vao .venv cua repo (khong can Admin).
if not defined PYEXE (
    echo [Design] Chua tim thay Python 3.10+ tren may nay. Dang tao .venv va cai Python ...
    where py >nul 2>nul
    if not errorlevel 1 (
        py -3 -m venv "%ROOT%\.venv" >nul 2>nul
    ) else (
        python -m venv "%ROOT%\.venv" >nul 2>nul
    )
    if exist "%ROOT%\.venv\Scripts\python.exe" set "PYEXE=%ROOT%\.venv\Scripts\python.exe"
)

if not defined PYEXE (
    echo.
    echo [Design] Khong the tu cai Python. Hay tai va cai dat Python 3.10+ tu https://www.python.org/downloads/
    echo          tick "Add python.exe to PATH", roi chay lai file .bat nay.
    pause
    exit /b 1
)

rem 3) Kiem tra / tu cai cac thu vien can thiet.
%PYEXE% -c "import flask, openpyxl, win32com.client, pythoncom, win32gui, winreg" >nul 2>nul
if errorlevel 1 (
    echo [Design] Dang cai dat thu vien can thiet ^(flask, openpyxl, pywin32, fonttools^)...
    %PYEXE% -m pip install --disable-pip-version-check -r "%REQ%"
    if errorlevel 1 (
        echo.
        echo [Design] Cai dat that bai. Kiem tra ket noi Internet hoac chay thu cong:
        echo          "%PYEXE%" -m pip install -r "%REQ%"
        pause
        exit /b 1
    )
    %PYEXE% -c "import flask, openpyxl, win32com.client, pythoncom, win32gui, winreg" >nul 2>nul
    if errorlevel 1 (
        echo [Design] Van thieu pywin32. Dang cai dat lai pywin32...
        %PYEXE% -m pip install --force-reinstall pywin32
        if errorlevel 1 (
            pause
            exit /b 1
        )
    )
)

rem 4) Kiem tra dieu kien Windows: Adobe Illustrator va WinRAR.
%PYEXE% -c "import winreg; winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r'SOFTWARE\Adobe\Illustrator')" >nul 2>nul
if errorlevel 1 (
    echo [Design] CANH BAO: Khong phat hien Adobe Illustrator trong registry.
    echo          Hay cai dat Adobe Illustrator tren may nay de xu ly file .ai.
)
if not exist "%ProgramFiles%\WinRAR\Rar.exe" (
    if not exist "%ProgramFiles(x86)%\WinRAR\Rar.exe" (
        echo [Design] CANH BAO: Khong tim thay WinRAR ^(Rar.exe^) - se khong dong goi duoc file .rar.
    )
)

if not defined SERVER_HOST set "SERVER_HOST=127.0.0.1"
if not defined DESIGN_SERVER_PORT set "DESIGN_SERVER_PORT=5057"

rem Neu da co backend dang chay o cong nay (vd tu Startup), khong mo them tien trinh.
%PYEXE% -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:%DESIGN_SERVER_PORT%/health', timeout=2).status==200 else 1)" >nul 2>nul
if not errorlevel 1 (
    echo [Design] Backend da dang chay tai http://127.0.0.1:%DESIGN_SERVER_PORT% - khong can khoi dong lai.
    exit /b 0
)

echo.
echo [Design] Khoi dong Design Backend tai http://%SERVER_HOST%:%DESIGN_SERVER_PORT%
echo [Design] May nay co the mo http://127.0.0.1:%DESIGN_SERVER_PORT% truc tiep tu trinh duyet.
echo [Design] Yeu cau: Windows + Adobe Illustrator + WinRAR ^(Rar.exe^).
echo [Design] Nhan Ctrl+C de dung server.
echo.
%PYEXE% "%SERVER%"
pause
