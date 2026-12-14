"""
Python Computer Vision AI Server for DiemdanhTKT.

Runs on http://127.0.0.1:5055 to scan student certificates (Họ và tên / MSSV)
and match the corresponding student sub-account.

Security layers
---------------
- Loopback-only by default (SERVER_HOST to override).
- CORS restricted to local/GitHub Pages origins (ALLOWED_ORIGINS to override).
- Optional shared token ``CV_SERVER_TOKEN`` via ``X-Bridge-Token``.
- Per-IP rate limiting, 12 MB body cap, image signature validation and
  sanitized student lists. Internal errors are logged, never returned raw.
"""

from __future__ import annotations

import base64
import binascii
import json
import os
from typing import Any, Dict, List

from flask import Flask, jsonify, request

from batch_algorithms import (
    build_student_index,
    extract_fields_from_lines,
    get_available_engines,
    match_student,
    scan_certificate_bytes,
)
from security_utils import (
    SlidingWindowLimiter,
    clean_text,
    install_cors,
    install_security,
    iter_limited,
    require_token,
    server_host,
)

app = Flask(__name__)
install_cors(app)
install_security(app, max_content_length=12 * 1024 * 1024)

_scan_limiter = SlidingWindowLimiter(limit=30, window_seconds=60)
_text_limiter = SlidingWindowLimiter(limit=120, window_seconds=60)
_health_limiter = SlidingWindowLimiter(limit=120, window_seconds=60)

MAX_IMAGE_BYTES = 10 * 1024 * 1024
MAX_STUDENTS = 10_000

_IMAGE_SIGNATURES = (
    (b"\xff\xd8\xff", "jpeg"),
    (b"\x89PNG\r\n\x1a\n", "png"),
    (b"GIF87a", "gif"),
    (b"GIF89a", "gif"),
)


def _looks_like_image(data: bytes) -> bool:
    if any(data.startswith(signature) for signature, _ in _IMAGE_SIGNATURES):
        return True
    # WEBP: RIFF....WEBP
    return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"


def _decode_base64_image(data_url_or_b64: str) -> bytes:
    raw = str(data_url_or_b64 or "").strip()
    if raw.startswith("data:"):
        if "," not in raw or ";base64" not in raw.split(",", 1)[0]:
            raise ValueError("Định dạng data URL không hợp lệ.")
        raw = raw.split(",", 1)[1]
    # Reject anything that is not plain base64 before decoding.
    raw = "".join(raw.split())
    if len(raw) > MAX_IMAGE_BYTES * 2:
        raise ValueError("Ảnh vượt quá dung lượng cho phép.")
    try:
        data = base64.b64decode(raw, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Dữ liệu ảnh base64 không hợp lệ.") from exc
    if len(data) > MAX_IMAGE_BYTES:
        raise ValueError("Ảnh vượt quá dung lượng cho phép.")
    return data


def _sanitize_students(raw: Any) -> List[Dict[str, str]]:
    if not isinstance(raw, list):
        return []
    result: List[Dict[str, str]] = []
    for item in iter_limited(raw, MAX_STUDENTS):
        if not isinstance(item, dict):
            continue
        result.append(
            {
                "name": clean_text(item.get("name", ""), 200),
                "mssv": clean_text(item.get("mssv", ""), 32),
                "lop": clean_text(item.get("lop", ""), 64),
                "dob": clean_text(item.get("dob", ""), 32),
            }
        )
    return result


@app.get("/health")
@require_token("CV_SERVER", _health_limiter)
def health() -> Any:
    engines = get_available_engines()
    has_ai_ocr = any(engines.get(k) for k in ("rapidocr", "easyocr", "pytesseract"))
    return jsonify(
        {
            "ok": True,
            "service": "DiemdanhTKT Python CV AI Server",
            "has_ai_ocr": has_ai_ocr,
            "engines": engines,
        }
    )


@app.post("/api/cv/scan")
@require_token("CV_SERVER", _scan_limiter)
def api_cv_scan() -> Any:
    try:
        students: List[Dict[str, str]] = []
        image_bytes: bytes = b""

        if request.content_type and "multipart/form-data" in request.content_type:
            file = request.files.get("image")
            if not file:
                return jsonify({"ok": False, "error": "Thiếu tệp ảnh 'image'."}), 400
            image_bytes = file.read(MAX_IMAGE_BYTES + 1)
            if len(image_bytes) > MAX_IMAGE_BYTES:
                return jsonify({"ok": False, "error": "Ảnh vượt quá dung lượng cho phép."}), 413
            students_raw = request.form.get("students", "[]")
            try:
                students = _sanitize_students(json.loads(students_raw) if students_raw else [])
            except (TypeError, ValueError):
                return jsonify({"ok": False, "error": "Danh sách sinh viên không hợp lệ."}), 400
        else:
            payload = request.get_json(silent=True) or {}
            b64 = payload.get("image_base64", "")
            if not b64:
                return jsonify({"ok": False, "error": "Thiếu dữ liệu 'image_base64'."}), 400
            image_bytes = _decode_base64_image(b64)
            students = _sanitize_students(payload.get("students") or [])

        if not image_bytes:
            return jsonify({"ok": False, "error": "Dữ liệu ảnh rỗng."}), 400
        if not _looks_like_image(image_bytes):
            return jsonify({"ok": False, "error": "Tệp gửi lên không phải ảnh hợp lệ."}), 400

        result = scan_certificate_bytes(image_bytes, students)
        return jsonify(result)
    except ValueError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400
    except Exception:
        app.logger.exception("Lỗi khi quét giấy chứng nhận")
        return jsonify({"ok": False, "error": "Đã xảy ra lỗi khi xử lý ảnh."}), 500


@app.post("/api/cv/match_text")
@require_token("CV_SERVER", _text_limiter)
def api_cv_match_text() -> Any:
    try:
        payload = request.get_json(silent=True) or {}
        raw_text = clean_text(payload.get("raw_text", ""), 20_000)
        lines_raw = payload.get("lines")
        if not isinstance(lines_raw, list):
            lines_raw = [ln.strip() for ln in raw_text.splitlines() if ln.strip()]
        lines = [clean_text(line, 500) for line in iter_limited(lines_raw, 2_000)]
        students = _sanitize_students(payload.get("students") or [])
        # Cap the text used as a raw fallback as well.
        raw_text = raw_text[:20_000]

        idx = build_student_index(students)
        extracted = extract_fields_from_lines(lines, raw_text, idx)
        match = match_student(extracted, idx)
        return jsonify(
            {
                "ok": True,
                "extracted": {
                    "name": extracted["best_name"]["raw"] if extracted["best_name"] else "",
                    "mssv": extracted["best_mssv"]["raw"] if extracted["best_mssv"] else "",
                    "lop": extracted["best_class"],
                    "raw_text": raw_text,
                },
                "match": match,
            }
        )
    except Exception:
        app.logger.exception("Lỗi khi đối chiếu văn bản OCR")
        return jsonify({"ok": False, "error": "Đã xảy ra lỗi khi xử lý văn bản."}), 500


if __name__ == "__main__":
    port = int(os.environ.get("CV_SERVER_PORT", "5055"))
    host = server_host("127.0.0.1")
    print(f"[CV AI] Starting DiemdanhTKT Python CV Server on http://{host}:{port}")
    print(f"[CV AI] Engines: {get_available_engines()}")
    app.run(host=host, port=port, debug=False)
