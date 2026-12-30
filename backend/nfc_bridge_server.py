"""
NFC Bridge Server for DiemdanhTKT.

Receives NFC card UID / NDEF scans from the Android NFC Reader app (via ADB
reverse or Wi-Fi LAN), ESP32/PN532, or other hardware readers and exposes them
to the web attendance UI via HTTP polling.

Security layers
---------------
- Binds to 127.0.0.1 by default (set SERVER_HOST=0.0.0.0 only when needed).
- CORS restricted to local/GitHub Pages origins (ALLOWED_ORIGINS to override).
- Shared token ``NFC_BRIDGE_TOKEN`` (header ``X-Bridge-Token``) required for
  non-loopback clients; remote access without a token is always rejected.
- Per-IP rate limiting and strict payload size/format validation.
"""

from __future__ import annotations

import os
import re
import threading
import time
from collections import deque
from typing import Any, Deque, Dict

from flask import Flask, jsonify, request

from security_utils import (
    SlidingWindowLimiter,
    clean_text,
    install_cors,
    install_security,
    require_token,
    server_host,
)

app = Flask(__name__)
install_cors(app)
install_security(app, max_content_length=64 * 1024)

_lock = threading.Lock()
_events: Deque[Dict[str, Any]] = deque(maxlen=100)
_seq = 0

# A phone polling every second stays well below these limits.
_read_limiter = SlidingWindowLimiter(limit=180, window_seconds=60)
_write_limiter = SlidingWindowLimiter(limit=60, window_seconds=60)

_UID_PATTERN = re.compile(r"^[0-9A-F]{0,64}$")


def _normalize_uid(raw_uid: str) -> str:
    cleaned = "".join(ch for ch in str(raw_uid or "").strip() if ch not in ":- ").upper()
    return cleaned if _UID_PATTERN.match(cleaned) else ""


@app.get("/health")
@require_token("NFC_BRIDGE", _read_limiter)
def health() -> Any:
    with _lock:
        current_seq = _seq
    return jsonify(
        {
            "ok": True,
            "service": "DiemdanhTKT NFC Bridge Server",
            "last_seq": current_seq,
        }
    )


@app.post("/api/nfc/scan")
@require_token("NFC_BRIDGE", _write_limiter)
def api_nfc_scan() -> Any:
    global _seq
    payload = request.get_json(silent=True) or request.form.to_dict() or {}
    uid = _normalize_uid(payload.get("uid", ""))
    ndef = clean_text(payload.get("ndef", ""), 1024).strip()
    source = clean_text(payload.get("source", "android"), 32).strip() or "android"

    if not uid and not ndef:
        return jsonify({"ok": False, "error": "Thiếu 'uid' hoặc 'ndef' hợp lệ."}), 400

    with _lock:
        _seq += 1
        event = {
            "seq": _seq,
            "uid": uid,
            "ndef": ndef,
            "source": source,
            "timestamp": time.time(),
        }
        _events.append(event)

    # Never log raw NDEF content (may contain personal data from the card).
    print(f"[NFC #{event['seq']}] source={source} uid={uid or '-'} ndef_len={len(ndef)}")
    return jsonify({"ok": True, "event": event})


@app.get("/api/nfc/latest")
@require_token("NFC_BRIDGE", _read_limiter)
def api_nfc_latest() -> Any:
    try:
        since = int(request.args.get("since", "0"))
    except ValueError:
        since = 0
    since = max(0, since)

    with _lock:
        new_events = [ev for ev in _events if ev["seq"] > since]
        current_seq = _seq

    return jsonify({"ok": True, "last_seq": current_seq, "events": new_events})


@app.post("/api/nfc/clear")
@require_token("NFC_BRIDGE", _write_limiter)
def api_nfc_clear() -> Any:
    with _lock:
        _events.clear()
    return jsonify({"ok": True})


if __name__ == "__main__":
    port = int(os.environ.get("NFC_SERVER_PORT", "5056"))
    host = server_host("127.0.0.1")
    print(f"[NFC Bridge] Starting DiemdanhTKT NFC Bridge Server on http://{host}:{port}")
    if host != "127.0.0.1" and not os.environ.get("NFC_BRIDGE_TOKEN"):
        print("[NFC Bridge] WARNING: đang mở ra mạng LAN nhưng chưa đặt NFC_BRIDGE_TOKEN!")
    app.run(host=host, port=port, debug=False)
