"""DiemdanhTKT Design Backend — Python API cho trang Design (Certificate Batch Generator).

Chạy cục bộ trên Windows (mặc định http://127.0.0.1:5057):

    python backend/design_server.py

Để nhiều laptop có Adobe Illustrator cùng phục vụ trang web (qua LAN), chạy
trên từng laptop:

    scripts\\start_design_server_lan.bat

hoặc đặt thủ công ``SERVER_HOST=0.0.0.0`` và ``DESIGN_SERVER_TOKEN=<token>``.
Trang Design lưu danh sách nhiều thiết bị (địa chỉ + token) để chuyển qua lại.

Backend điều khiển Adobe Illustrator qua COM Automation + ExtendScript (JSX),
đọc Excel bằng openpyxl, xuất PNG và đóng gói RAR bằng WinRAR (Rar.exe).
Trình duyệt (kể cả khi website deploy trên GitHub Pages) chỉ giao tiếp với
backend này qua HTTP API; không truy cập trực tiếp ổ đĩa máy chủ.

Lớp bảo mật dùng chung với các server hiện có (security_utils.py):
- Mặc định chỉ lắng nghe loopback; bật LAN bằng SERVER_HOST=0.0.0.0.
- CORS giới hạn origin localhost / LAN nội bộ / GitHub Pages
  (ALLOWED_ORIGINS để thêm tên miền khác).
- Token chia sẻ ``DESIGN_SERVER_TOKEN`` qua header ``X-Bridge-Token``
  (bắt buộc với client không phải loopback).
- Giới hạn tần suất gọi API và dung lượng tệp tải lên.
"""

from __future__ import annotations

import atexit
import logging
import os
import re
import secrets
import socket
import sys
import tempfile
from functools import wraps
from typing import Any, Callable

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

from flask import Flask, Response, jsonify, request, send_file  # noqa: E402

from design.engine import DesignEngine, DesignError  # noqa: E402
from security_utils import (  # noqa: E402
    SlidingWindowLimiter,
    clean_text,
    configured_token,
    install_cors,
    install_security,
    is_origin_allowed,
    require_token,
    server_host,
)

SCRIPTS_DIR = os.path.join(BASE_DIR, "design", "scripts")
DEFAULT_WORK_DIR = os.environ.get("DESIGN_WORK_DIR") or os.path.join(
    tempfile.gettempdir(), "diemdanh_design_workspace"
)
MAX_UPLOAD_BYTES = 80 * 1024 * 1024
TOKEN_RE = re.compile(r"^p\d+_\d+$")


def create_app(work_dir: str | None = None) -> Flask:
    """Tạo Flask app gắn với một DesignEngine riêng (tiện cho kiểm thử)."""
    app = Flask(__name__)
    app.config["JSON_AS_ASCII"] = False
    install_cors(app)
    install_security(app, max_content_length=MAX_UPLOAD_BYTES)

    engine = DesignEngine(SCRIPTS_DIR, work_dir or DEFAULT_WORK_DIR)
    app.config["DESIGN_ENGINE"] = engine
    atexit.register(engine.shutdown)

    # Cho phép trình duyệt từ GitHub Pages gọi loopback (Private Network Access).
    @app.after_request
    def _allow_private_network(response: Response) -> Response:  # noqa: ANN202
        if request.method == "OPTIONS" and request.headers.get("Access-Control-Request-Private-Network"):
            origin = request.headers.get("Origin") or ""
            if origin and is_origin_allowed(origin):
                response.headers["Access-Control-Allow-Private-Network"] = "true"
        return response

    _state_limiter = SlidingWindowLimiter(limit=3600, window_seconds=60)
    _action_limiter = SlidingWindowLimiter(limit=900, window_seconds=60)
    _upload_limiter = SlidingWindowLimiter(limit=60, window_seconds=60)
    _download_limiter = SlidingWindowLimiter(limit=900, window_seconds=60)

    def json_api(fn: Callable) -> Callable:
        @wraps(fn)
        def wrapper(*args: Any, **kwargs: Any):
            try:
                result = fn(*args, **kwargs)
                if isinstance(result, Response):
                    return result
                return jsonify(result)
            except DesignError as exc:
                return jsonify({"ok": False, "error": exc.message, "code": exc.code}), exc.status
            except Exception:  # noqa: BLE001
                app.logger.exception("Lỗi xử lý API Design")
                return (
                    jsonify({"ok": False, "error": "Đã xảy ra lỗi khi xử lý yêu cầu.", "code": "INTERNAL"}),
                    500,
                )

        return wrapper

    def _payload() -> dict:
        data = request.get_json(silent=True)
        return data if isinstance(data, dict) else {}

    def _state_response(state: dict, **extra: Any) -> dict:
        body = {"ok": True, "state": state}
        body.update(extra)
        return body

    def _save_upload(kind: str) -> tuple[str, str]:
        f = request.files.get("file")
        if f is None or not getattr(f, "filename", ""):
            raise DesignError("Thiếu tệp tin tải lên.", 400, "NO_FILE")
        raw_name = str(f.filename).replace("\\", "/")
        orig_name = clean_text(os.path.basename(raw_name), 200).strip() or "file"
        ext = os.path.splitext(orig_name)[1].lower()
        if kind == "ai":
            if ext != ".ai":
                raise DesignError("Vui lòng chọn tệp Adobe Illustrator (.ai).", 400, "BAD_FILE_TYPE")
            dest = os.path.join(engine.uploads_dir, "template.ai")
        else:
            if ext != ".xlsx":
                raise DesignError("Vui lòng chọn tệp Excel (.xlsx).", 400, "BAD_FILE_TYPE")
            dest = os.path.join(engine.uploads_dir, "students.xlsx")
        try:
            f.save(dest)
        except Exception as exc:  # noqa: BLE001
            raise DesignError(f"Không lưu được tệp tải lên: {exc}", 500, "SAVE_FAILED") from exc
        if not os.path.isfile(dest) or os.path.getsize(dest) <= 0:
            raise DesignError("Tệp tải lên rỗng hoặc không hợp lệ.", 400, "EMPTY_FILE")
        return dest, orig_name

    # ------------------------------------------------------------------
    # Health & state
    # ------------------------------------------------------------------
    @app.get("/health")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def health():
        return {
            "ok": True,
            "service": "DiemdanhTKT Design Backend",
            "version": "1.0.0",
            "device_name": os.environ.get("DESIGN_DEVICE_NAME") or socket.gethostname(),
            "token_required": bool(configured_token("DESIGN_SERVER")),
            "winrar": bool(engine.has_winrar),
            "pywin32": bool(engine.has_pywin32),
        }

    @app.get("/api/design/state")
    @require_token("DESIGN_SERVER", _state_limiter)
    @json_api
    def api_state():
        return engine.get_state()

    @app.get("/api/design/students")
    @require_token("DESIGN_SERVER", _state_limiter)
    @json_api
    def api_students():
        return engine.get_students()

    # ------------------------------------------------------------------
    # Workspace / nguồn dữ liệu
    # ------------------------------------------------------------------
    @app.post("/api/design/reset")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def api_reset():
        return _state_response(engine.reset())

    @app.post("/api/design/ai/open")
    @require_token("DESIGN_SERVER", _upload_limiter)
    @json_api
    def api_ai_open():
        path, orig_name = _save_upload("ai")
        state = engine.open_ai(path, orig_name)
        return _state_response(state)

    @app.post("/api/design/excel/open")
    @require_token("DESIGN_SERVER", _upload_limiter)
    @json_api
    def api_excel_open():
        path, orig_name = _save_upload("excel")
        state = engine.open_excel(path, orig_name)
        return _state_response(state)

    @app.post("/api/design/excel/sheet")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def api_excel_sheet():
        sheet = str(_payload().get("sheet_name") or "")
        return _state_response(engine.select_sheet(sheet))

    # ------------------------------------------------------------------
    # Liên kết dữ liệu / chỉnh sửa chữ
    # ------------------------------------------------------------------
    @app.post("/api/design/mapping/column")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def api_mapping_column():
        data = _payload()
        return _state_response(
            engine.set_column(str(data.get("field_key") or ""), str(data.get("excel_column") or ""))
        )

    @app.post("/api/design/mapping/link")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def api_mapping_link():
        data = _payload()
        state, warnings = engine.link_frame(data.get("field_key"), data.get("frame_index"))
        return _state_response(state, warnings=warnings)

    @app.post("/api/design/mapping/update")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def api_mapping_update():
        data = _payload()
        alignment = data.get("alignment") if "alignment" in data else None
        scan_bounds: Any = "KEEP"
        if "scan_bounds" in data:
            scan_bounds = data.get("scan_bounds")
        return _state_response(
            engine.update_mapping(str(data.get("field_key") or ""), alignment=alignment, scan_bounds=scan_bounds)
        )

    @app.post("/api/design/mapping/unlink")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def api_mapping_unlink():
        data = _payload()
        return _state_response(engine.unlink_frame(str(data.get("field_key") or "")))

    @app.post("/api/design/mapping/auto_detect")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def api_mapping_auto_detect():
        state, info = engine.auto_detect()
        return _state_response(state, info=info)

    @app.post("/api/design/text/update")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def api_text_update():
        data = _payload()
        return _state_response(engine.update_text(str(data.get("field_key") or ""), data.get("props")))

    @app.get("/api/design/fonts")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def api_fonts():
        return engine.get_fonts()

    # ------------------------------------------------------------------
    # Xem trước
    # ------------------------------------------------------------------
    @app.post("/api/design/preview")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def api_preview():
        data = _payload()
        row_index = data.get("row_index", -1)
        return _state_response(engine.render_preview(row_index))

    @app.get("/api/design/preview/<token>")
    @require_token("DESIGN_SERVER", _download_limiter)
    def api_preview_image(token: str):
        if not TOKEN_RE.match(token or ""):
            return jsonify({"ok": False, "error": "Mã ảnh xem trước không hợp lệ."}), 404
        path = engine.get_preview_path(token)
        if not path or not os.path.isfile(path):
            return jsonify({"ok": False, "error": "Ảnh xem trước không còn tồn tại. Vui lòng tạo lại."}), 404
        return send_file(path, mimetype="image/png", max_age=0)

    # ------------------------------------------------------------------
    # Xử lý hàng loạt
    # ------------------------------------------------------------------
    @app.post("/api/design/batch/start")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def api_batch_start():
        return _state_response(engine.start_batch(_payload()))

    @app.post("/api/design/batch/pause")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def api_batch_pause():
        return _state_response(engine.pause_batch())

    @app.post("/api/design/batch/resume")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def api_batch_resume():
        return _state_response(engine.resume_batch())

    @app.post("/api/design/batch/stop")
    @require_token("DESIGN_SERVER", _action_limiter)
    @json_api
    def api_batch_stop():
        return _state_response(engine.stop_batch())

    @app.get("/api/design/output/rar")
    @require_token("DESIGN_SERVER", _download_limiter)
    def api_download_rar():
        info = engine.get_rar()
        if not info:
            return jsonify({"ok": False, "error": "Chưa có file RAR nào được tạo."}), 404
        return send_file(
            info["path"],
            mimetype="application/vnd.rar",
            as_attachment=True,
            download_name=info["filename"],
            max_age=0,
        )

    return app


def _lan_addresses() -> list[str]:
    """Các địa chỉ IPv4 nội bộ để in hướng dẫn kết nối từ máy khác."""
    addresses: list[str] = []
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = str(info[4][0])
            if ip and not ip.startswith("127.") and ip not in addresses:
                addresses.append(ip)
    except OSError:
        pass
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            probe.connect(("8.8.8.8", 80))
            ip = str(probe.getsockname()[0])
            if ip and not ip.startswith("127.") and ip not in addresses:
                addresses.insert(0, ip)
        finally:
            probe.close()
    except OSError:
        pass
    return addresses


def _ensure_lan_token() -> str:
    """Đọc hoặc tự sinh token lưu bền trong ``.design_token`` cho chế độ LAN."""
    token = configured_token("DESIGN_SERVER")
    if token:
        return token
    if (os.environ.get("DESIGN_AUTO_TOKEN") or "1").strip() == "0":
        return ""
    token_file = os.path.join(os.path.dirname(BASE_DIR), ".design_token")
    try:
        if os.path.isfile(token_file):
            with open(token_file, "r", encoding="utf-8") as fh:
                token = fh.read().strip()
        if not token:
            token = secrets.token_urlsafe(18)
            with open(token_file, "w", encoding="utf-8") as fh:
                fh.write(token + "\n")
        os.environ["DESIGN_SERVER_TOKEN"] = token
    except OSError as exc:
        logging.warning("Không đọc/ghi được .design_token: %s", exc)
    return token


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
    port = int(os.environ.get("DESIGN_SERVER_PORT", "5057"))
    host = server_host("127.0.0.1")
    lan_mode = host in ("0.0.0.0", "::") or not (
        host == "localhost" or host == "::1" or host.startswith("127.")
    )
    if lan_mode:
        _ensure_lan_token()
    application = create_app()
    token = configured_token("DESIGN_SERVER")
    print(f"[Design] DiemdanhTKT Design Backend đang chạy tại http://{host}:{port}")
    print(f"[Design] Thiết bị: {os.environ.get('DESIGN_DEVICE_NAME') or socket.gethostname()}")
    if lan_mode:
        for ip in _lan_addresses():
            print(f"[Design] Máy khác trong LAN có thể kết nối: http://{ip}:{port}")
        if token:
            print(f"[Design] Token truy cập (X-Bridge-Token): {token}")
        else:
            print(
                "[Design] CẢNH BÁO: chưa đặt DESIGN_SERVER_TOKEN — máy khác sẽ bị từ chối (401). "
                "Hãy chạy scripts\\start_design_server_lan.bat hoặc đặt biến môi trường DESIGN_SERVER_TOKEN."
            )
    else:
        print("[Design] Chỉ nhận kết nối từ máy này. Cần nhiều laptop/LAN? Chạy scripts\\start_design_server_lan.bat.")
    print("[Design] Nhấn Ctrl+C để dừng. Yêu cầu: Windows + Adobe Illustrator + WinRAR (Rar.exe).")
    application.run(host=host, port=port, debug=False, threaded=True)
