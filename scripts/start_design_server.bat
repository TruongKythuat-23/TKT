@echo off
chcp 65001 >nul
setlocal
set "ROOT=%~dp0.."
set "SERVER=%ROOT%\backend\design_server.py"

rem Chon interpreter dau tien co du thu vien (venv cua repo -> python he thong).
set "PYEXE="
for %%P in ("%ROOT%\.venv\Scripts\python.exe" "%ROOT%\.venv\python.exe" "python") do (
    if not defined PYEXE (
        "%%~P" -c "import flask, openpyxl, win32com.client, pythoncom, win32gui, winreg" >nul 2>nul
        if not errorlevel 1 set "PYEXE=%%~P"
    )
)

if not defined PYEXE (
    echo [Design] Khong tim thay Python co du thu vien can thiet ^(flask, openpyxl, pywin32^).
    echo [Design] Hay cai dat bang lenh:
    echo         python -m pip install -r "%ROOT%\backend\design\requirements.txt"
    pause
    exit /b 1
)

echo [Design] Khoi dong DiemdanhTKT Design Backend (port 5057)...
echo [Design] Yeu cau: Windows, Adobe Illustrator, WinRAR (Rar.exe).
"%PYEXE%" "%SERVER%"
pause
