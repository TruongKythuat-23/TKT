@echo off
chcp 65001 >nul
setlocal EnableExtensions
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

rem Che do LAN: lang nghe moi card mang de laptop khac / dien thoai ket noi duoc.
if not defined SERVER_HOST set "SERVER_HOST=0.0.0.0"
if not defined DESIGN_SERVER_PORT set "DESIGN_SERVER_PORT=5057"
set "PYTHONIOENCODING=utf-8"

rem Token: backend tu doc/tao file .design_token (gitignored), hoac dung DESIGN_SERVER_TOKEN neu da dat san.
echo [Design] Khoi dong DiemdanhTKT Design Backend o che do LAN (SERVER_HOST=%SERVER_HOST%, port %DESIGN_SERVER_PORT%)...
echo [Design] Dia chi va token truy cap se duoc in ben duoi.
echo [Design] Mo web Design bang HTTP LAN (khong phai HTTPS): trang se tu dau va ket noi den backend cua may nay.
echo [Design] Yeu cau: Windows, Adobe Illustrator, WinRAR (Rar.exe).
echo [Design] Lan dau chay: cho phep port %DESIGN_SERVER_PORT% trong Windows Firewall cho mang Private.
echo.
"%PYEXE%" "%SERVER%"
pause
