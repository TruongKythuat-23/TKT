"""
NFC Bridge Server for DiemdanhTKT.
Receives NFC card UID / NDEF scans from the Android NFC Reader app (via ADB reverse
or Wi-Fi LAN), ESP32/PN532, or other hardware readers and exposes them to the
web attendance UI via HTTP polling.
"""

from __future__ import annotations

import os
import threading
import time
from collections import deque
from typing import Any, Deque, Dict

from flask import Flask, jsonify, request
from flask_cors import CORS

app = Flask(__name__)
CORS(app)

_lock = threading.Lock()
_events: Deque[Dict[str, Any]] = deque(maxlen=100)
_seq = 0


def _normalize_uid(raw_uid: str) -> str:
    return "".join(ch for ch in str(raw_uid or "").strip() if ch not in ":- ").upper()


@app.get("/health")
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
def api_nfc_scan() -> Any:
    global _seq
    payload = request.get_json(silent=True) or request.form.to_dict() or {}
    uid = _normalize_uid(payload.get("uid", ""))
    ndef = str(payload.get("ndef", "") or "").strip()
    source = str(payload.get("source", "android") or "android").strip()

    if not uid and not ndef:
        return jsonify({"ok": False, "error": "Thiếu 'uid' hoặc 'ndef'."}), 400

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

    print(f"[NFC #{event['seq']}] source={source} uid={uid or '-'} ndef={ndef or '-'}")
    return jsonify({"ok": True, "event": event})


@app.get("/api/nfc/latest")
def api_nfc_latest() -> Any:
    try:
        since = int(request.args.get("since", "0"))
    except ValueError:
        since = 0

    with _lock:
        new_events = [ev for ev in _events if ev["seq"] > since]
        current_seq = _seq

    return jsonify(
        {
            "ok": True,
            "last_seq": current_seq,
            "events": new_events,
        }
    )


@app.post("/api/nfc/clear")
def api_nfc_clear() -> Any:
    with _lock:
        _events.clear()
    return jsonify({"ok": True})


if __name__ == "__main__":
    port = int(os.environ.get("NFC_SERVER_PORT", "5056"))
    print(f"[NFC Bridge] Starting DiemdanhTKT NFC Bridge Server on http://0.0.0.0:{port}")
    app.run(host="0.0.0.0", port=port, debug=False)
