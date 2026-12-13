@echo off
set "ROOT=%~dp0.."
echo [NFC Bridge] Khoi dong DiemdanhTKT NFC Bridge Server (port 5056)...

if exist "%ROOT%\.venv\Scripts\python.exe" (
    "%ROOT%\.venv\Scripts\python.exe" "%ROOT%\backend\nfc_bridge_server.py"
) else if exist "%ROOT%\.venv\python.exe" (
    "%ROOT%\.venv\python.exe" "%ROOT%\backend\nfc_bridge_server.py"
) else (
    python "%ROOT%\backend\nfc_bridge_server.py"
)
pause
