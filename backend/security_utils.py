"""Shared security helpers for the DiemdanhTKT local servers.

Provides several independent layers of protection:

1. Origin allow-list (CORS) so random websites cannot talk to the local server.
2. Optional shared-secret token (``X-Bridge-Token``) for non-loopback clients.
3. Sliding-window rate limiting per client IP.
4. Request body size limits and hardened response headers.

Nothing here requires a database; state is kept in memory per process.
"""

from __future__ import annotations

import hmac
import ipaddress
import os
import threading
import time
from collections import defaultdict, deque
from functools import wraps
from typing import Callable, Deque, Dict, Iterable, List, Optional
from urllib.parse import urlparse

from flask import Response, jsonify, request

# ---------------------------------------------------------------------------
# Configuration helpers
# ---------------------------------------------------------------------------


def allowed_origins() -> List[str]:
    """Extra exact origins allowed to call this server.

    Override with the ``ALLOWED_ORIGINS`` environment variable (comma
    separated) when the frontend is hosted somewhere else.
    """
    raw = (os.environ.get("ALLOWED_ORIGINS") or "").strip()
    return [item.strip() for item in raw.split(",") if item.strip()] if raw else []


def _is_local_or_lan_host(host: str) -> bool:
    """True for loopback, private/LAN IPs and local-only hostnames."""
    host = (host or "").strip().lower()
    if not host:
        return False
    if host in ("localhost", "127.0.0.1", "::1") or host.endswith(".localhost"):
        return True
    # Tên máy nội bộ (không có dấu chấm) hoặc tên miền mDNS .local.
    if "." not in host or host.endswith(".local"):
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return bool(ip.is_private or ip.is_loopback or ip.is_link_local)


def is_origin_allowed(origin: str) -> bool:
    """Allow file:// (null), localhost/LAN hosts and GitHub Pages by default."""
    if not origin:
        return False
    if origin == "null":
        return True
    try:
        parsed = urlparse(origin)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").lower()
    if _is_local_or_lan_host(host):
        return True
    if parsed.scheme == "https" and host.endswith(".github.io"):
        return True
    return origin in allowed_origins()


def install_cors(app) -> None:
    """Send CORS headers only for explicitly allowed origins."""

    @app.after_request
    def _cors(response: Response) -> Response:  # noqa: ANN202
        origin = request.headers.get("Origin")
        if origin and is_origin_allowed(origin):
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Vary"] = "Origin"
            response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
            response.headers["Access-Control-Allow-Headers"] = "Content-Type, X-Bridge-Token"
            response.headers["Access-Control-Max-Age"] = "600"
        return response


def server_host(default: str = "127.0.0.1") -> str:
    """Bind address. Loopback by default so the server is not exposed to the LAN."""
    return (os.environ.get("SERVER_HOST") or default).strip()


def int_env(name: str, default: int, minimum: int = 1, maximum: int = 10_000) -> int:
    try:
        value = int(os.environ.get(name, default))
    except (TypeError, ValueError):
        value = default
    return max(minimum, min(maximum, value))


# ---------------------------------------------------------------------------
# Rate limiting
# ---------------------------------------------------------------------------


class SlidingWindowLimiter:
    """Simple per-key sliding-window limiter (thread safe, in-memory)."""

    def __init__(self, limit: int, window_seconds: float) -> None:
        self.limit = max(1, int(limit))
        self.window = max(1.0, float(window_seconds))
        self._lock = threading.Lock()
        self._events: Dict[str, Deque[float]] = defaultdict(deque)

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            bucket = self._events[key]
            while bucket and now - bucket[0] > self.window:
                bucket.popleft()
            if len(bucket) >= self.limit:
                return False
            bucket.append(now)
            # Prevent unbounded memory growth from many distinct IPs.
            if len(self._events) > 4096:
                for stale_key in [k for k, v in self._events.items() if not v][:1024]:
                    self._events.pop(stale_key, None)
            return True


def client_ip() -> str:
    # Do not trust X-Forwarded-For here: these servers are not behind a proxy.
    return request.remote_addr or "unknown"


def is_loopback_request() -> bool:
    ip = client_ip()
    return ip == "::1" or ip.startswith("127.")


# ---------------------------------------------------------------------------
# Shared-secret token
# ---------------------------------------------------------------------------


def configured_token(scope: str) -> str:
    """Token for a scope, e.g. ``NFC_BRIDGE_TOKEN`` or ``CV_SERVER_TOKEN``."""
    return (
        os.environ.get(f"{scope}_TOKEN")
        or os.environ.get("DIEMDANH_BRIDGE_TOKEN")
        or ""
    ).strip()


def require_token(scope: str, limiter: Optional[SlidingWindowLimiter] = None) -> Callable:
    """Protect a route with rate limiting and an optional shared token.

    Behaviour:
    - Always applies the rate limiter (if given).
    - If a token is configured, ``X-Bridge-Token`` must match it.
    - If no token is configured, only loopback clients are accepted.
    """

    def decorator(view: Callable) -> Callable:
        @wraps(view)
        def wrapper(*args, **kwargs):
            if limiter is not None and not limiter.allow(client_ip()):
                return jsonify({"ok": False, "error": "Quá nhiều yêu cầu. Vui lòng thử lại sau."}), 429

            expected = configured_token(scope)
            if expected:
                supplied = request.headers.get("X-Bridge-Token", "")
                if not hmac.compare_digest(supplied, expected):
                    return jsonify({"ok": False, "error": "Không có quyền truy cập."}), 401
            elif not is_loopback_request():
                # No token configured and the caller is remote -> refuse.
                return jsonify({"ok": False, "error": "Không có quyền truy cập."}), 401

            return view(*args, **kwargs)

        return wrapper

    return decorator


# ---------------------------------------------------------------------------
# Response hardening
# ---------------------------------------------------------------------------


def harden_response(response: Response) -> Response:
    headers = response.headers
    headers.setdefault("X-Content-Type-Options", "nosniff")
    headers.setdefault("X-Frame-Options", "DENY")
    headers.setdefault("Referrer-Policy", "no-referrer")
    headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    headers.setdefault("Cross-Origin-Resource-Policy", "same-site")
    headers.setdefault("Cache-Control", "no-store")
    return response


def install_security(app, max_content_length: int) -> None:
    """Apply size limit, security headers and safe error handlers to a Flask app."""
    app.config["MAX_CONTENT_LENGTH"] = max_content_length

    @app.after_request
    def _after_request(response: Response) -> Response:  # noqa: ANN202
        return harden_response(response)

    @app.errorhandler(413)
    def _too_large(_error):  # noqa: ANN202
        return jsonify({"ok": False, "error": "Dữ liệu gửi lên quá lớn."}), 413

    @app.errorhandler(404)
    def _not_found(_error):  # noqa: ANN202
        return jsonify({"ok": False, "error": "Không tìm thấy tài nguyên."}), 404

    @app.errorhandler(405)
    def _not_allowed(_error):  # noqa: ANN202
        return jsonify({"ok": False, "error": "Phương thức không được phép."}), 405


def clean_text(value, max_length: int) -> str:
    """Coerce to string, strip control characters and cap the length."""
    text = str(value or "")
    text = "".join(ch for ch in text if ch == "\n" or ch == "\t" or ord(ch) >= 32)
    return text[:max_length]


def iter_limited(items: Iterable, limit: int):
    for index, item in enumerate(items):
        if index >= limit:
            return
        yield item
