@echo off
echo [ADB] Thiet lap chuyen tiep cong USB cho App Android NFC Reader (5056 -> 5056)...
adb devices
adb reverse tcp:5056 tcp:5056
if %ERRORLEVEL% EQU 0 (
    echo [OK] Thanh cong! Tren dien thoai Android, nhap URL: http://127.0.0.1:5056
) else (
    echo [LOI] Khong tim thay thiet bi ADB. Hay bat USB Debugging hoac dung IP Wi-Fi LAN.
)
pause
