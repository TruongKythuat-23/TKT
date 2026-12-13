"""
Python Computer Vision AI Server for DiemdanhTKT.
Runs on http://127.0.0.1:5055 to scan student certificates (Họ và tên / MSSV)
and match the corresponding student sub-account.
"""

from __future__ import annotations

import base64
import json
import os
from typing import Any, Dict, List

from flask import Flask, jsonify, request
from flask_cors import CORS

from batch_algorithms import (
    build_student_index,
    extract_fields_from_lines,
    get_available_engines,
    match_student,
    scan_certificate_bytes,
)

app = Flask(__name__)
CORS(app)


def _decode_base64_image(data_url_or_b64: str) -> bytes:
    raw = str(data_url_or_b64 or "").strip()
    if "," in raw and raw.startswith("data:"):
        raw = raw.split(",", 1)[1]
    return base64.b64decode(raw)


@app.get("/health")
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
def api_cv_scan() -> Any:
    try:
        students: List[Dict[str, Any]] = []
        image_bytes: bytes = b""

        if request.content_type and "multipart/form-data" in request.content_type:
            file = request.files.get("image")
            if not file:
                return jsonify({"ok": False, "error": "Thiếu tệp ảnh 'image'."}), 400
            image_bytes = file.read()
            students_raw = request.form.get("students", "[]")
            students = json.loads(students_raw) if students_raw else []
        else:
            payload = request.get_json(silent=True) or {}
            b64 = payload.get("image_base64", "")
            if not b64:
                return jsonify({"ok": False, "error": "Thiếu dữ liệu 'image_base64'."}), 400
            image_bytes = _decode_base64_image(b64)
            students = payload.get("students") or []

        if not image_bytes:
            return jsonify({"ok": False, "error": "Dữ liệu ảnh rỗng."}), 400

        result = scan_certificate_bytes(image_bytes, students)
        return jsonify(result)
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 500


@app.post("/api/cv/match_text")
def api_cv_match_text() -> Any:
    try:
        payload = request.get_json(silent=True) or {}
        raw_text = str(payload.get("raw_text", ""))
        lines = payload.get("lines") or [ln.strip() for ln in raw_text.splitlines() if ln.strip()]
        students = payload.get("students") or []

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
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 500


if __name__ == "__main__":
    port = int(os.environ.get("CV_SERVER_PORT", "5055"))
    print(f"[CV AI] Starting DiemdanhTKT Python CV Server on http://127.0.0.1:{port}")
    print(f"[CV AI] Engines: {get_available_engines()}")
    app.run(host="127.0.0.1", port=port, debug=False)

