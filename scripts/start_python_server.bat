@echo off
set "ROOT=%~dp0.."
echo [CV AI] Khoi dong DiemdanhTKT Python CV Server (port 5055)...

if exist "%ROOT%\.venv\Scripts\python.exe" (
    "%ROOT%\.venv\Scripts\python.exe" "%ROOT%\backend\batch_upload_server.py"
) else if exist "%ROOT%\.venv\python.exe" (
    "%ROOT%\.venv\python.exe" "%ROOT%\backend\batch_upload_server.py"
) else (
    python "%ROOT%\backend\batch_upload_server.py"
)
pause
