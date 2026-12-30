@echo off
chcp 65001 >nul
setlocal EnableExtensions
set "ROOT=%~dp0.."
set "SERVER_BAT=%~dp0start_design_server.bat"
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "VBS_FILE=%STARTUP_DIR%\DiemdanhTKT_Design_Backend.vbs"
set "VBS_TMP=%TEMP%\DiemdanhTKT_Design_Backend.vbs"

echo ============================================================
echo  DiemdanhTKT - Tu dong chay Design Backend khi dang nhap Windows
echo ============================================================
echo.
echo  Trinh duyet khong the tu chay file .bat khi mo web (luat bao mat).
echo  Cong cu nay tao mot muc trong Startup cua nguoi dung hien tai
echo  de `%SERVER_BAT%` tu chay ngam moi lan dang nhap Windows.
echo  Khong can quyen Admin. Sau do mo web va vao tab Design la tu ket noi.
echo.

if not exist "%SERVER_BAT%" (
    echo [LOI] Khong tim thay "%SERVER_BAT%"
    pause
    exit /b 1
)
if not exist "%STARTUP_DIR%" (
    echo [LOI] Khong tim thay thu muc Startup: "%STARTUP_DIR%"
    pause
    exit /b 1
)

rem Tao file .vbs kich hoat .bat ngam (khong hien cua so cmd).
rem Viet qua file tam de tranh loi thay the dau & cua cmd khi echo.
> "%VBS_TMP%" echo ' DiemdanhTKT - tu chay Design Backend khi dang nhap
>> "%VBS_TMP%" echo Set objShell = CreateObject("WScript.Shell")
>> "%VBS_TMP%" echo objShell.Run "%SERVER_BAT%", 0, False
copy /y "%VBS_TMP%" "%VBS_FILE%" >nul
del /f /q "%VBS_TMP%" >nul 2>nul

echo [Design] Da tao: "%VBS_FILE%"
echo [Design] Backend se tu dong chay ngam khi ban dang nhap Windows.
echo.

echo [Design] Kich hoat ngay (khong can khoi dong lai may)...
wscript "%VBS_FILE%"
timeout /t 5 /nobreak >nul

echo [Design] Kiem tra backend:
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:5057/health' -UseBasicParsing -TimeoutSec 3; Write-Host ('HTTP ' + $r.StatusCode + ': ' + $r.Content) } catch { Write-Host 'CHUA KET NOI - hay doi them vai giay hoac chay scripts\start_design_server.bat' }"

echo.
echo ------------------------------------------------------------
echo  De tat autostart: xoa file "%VBS_FILE%"
echo ------------------------------------------------------------
echo.
pause
