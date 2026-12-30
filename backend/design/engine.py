"""Core engine for the web Design workspace.

Một luồng worker riêng sở hữu COM Automation của Adobe Illustrator (giống
``core/worker.py`` của ứng dụng desktop), trong khi các request Flask chỉ đẩy
lệnh vào hàng đợi và đọc trạng thái đã đồng bộ. Toàn bộ trạng thái phiên làm
việc (tài liệu .ai, Excel, liên kết vùng chữ, sinh viên, tiến trình xuất PNG /
RAR, ảnh xem trước) được giữ trong bộ nhớ tiến trình backend.
"""

from __future__ import annotations

import logging
import os
import queue
import shutil
import tempfile
import threading
import time
from collections import OrderedDict
from concurrent.futures import Future, TimeoutError as FuturesTimeoutError
from typing import Any, Dict, List, Optional, Tuple

from . import illustrator_bridge as _bridge_mod
from .batch_processor import BatchProcessor
from .excel_reader import ExcelReader, StudentRecord
from .field_detection import (
    FIELD_LABELS,
    FIELD_ORDER,
    detect_text_frames,
    frame_identity,
    resolve_text_frame_ref,
    same_text_frame,
)
from .font_manager import FontManager
from .illustrator_bridge import IllustratorBridge, IllustratorError
from .png_exporter import (
    ExportConfig,
    build_unique_png_paths,
    cleanup_ascii_temp_root,
    create_rar_from_folder,
    find_exported_png,
    find_rar_executable,
    format_rar_filename,
    get_ascii_temp_root,
    move_file_replace,
    safe_remove_file,
)
from .text_mapping import FieldMapping, MappingConfig, TextFrameRef

try:  # pythoncom chỉ có trên Windows khi đã cài pywin32
    import pythoncom  # type: ignore
except Exception:  # pragma: no cover
    pythoncom = None

logger = logging.getLogger("diemdanh.design.engine")

PREVIEW_CACHE_LIMIT = 10
EXCEL_PREVIEW_PPI = 100
STUDENT_PREVIEW_PPI = 120
ALLOWED_ALIGNMENTS = ("LEFT", "CENTER", "RIGHT", "FULLJUSTIFY")


class DesignError(Exception):
    """Lỗi nghiệp vụ có thông điệp tiếng Việt thân thiện với người dùng."""

    def __init__(self, message: str, status: int = 400, code: str = "DESIGN_ERROR"):
        super().__init__(message)
        self.message = message
        self.status = int(status)
        self.code = code


def _clamp(value: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, value))


class DesignEngine:
    """Quản lý phiên Design: tài liệu Illustrator, Excel, mapping và batch job."""

    def __init__(self, scripts_dir: str, work_dir: str):
        self.scripts_dir = os.path.abspath(scripts_dir)
        self.work_dir = os.path.abspath(work_dir)
        self.uploads_dir = os.path.join(self.work_dir, "uploads")
        self.previews_dir = os.path.join(self.work_dir, "previews")
        self.output_dir = os.path.join(self.work_dir, "output")
        self.staging_root = os.path.join(self.work_dir, "staging")
        self._prepare_workspace()

        self.ascii_root = get_ascii_temp_root(self.work_dir)

        self._state_lock = threading.RLock()
        self._op_lock = threading.RLock()

        # --- Trạng thái phiên ---
        self.ai_source_name = ""
        self.document: Optional[Dict[str, Any]] = None
        self.excel: Optional[Dict[str, Any]] = None
        self.raw_rows: List[Dict[str, str]] = []
        self.mapping_cfg = MappingConfig()
        self.students: List[StudentRecord] = []
        self.students_rev = 0
        self.auto_shrink_name = True
        self.min_font_size = 10.0
        self.batch_size = 10

        self.job: Dict[str, Any] = self._new_idle_job()
        self.rar_info: Optional[Dict[str, Any]] = None

        self._preview_gen = 0
        self._preview_cache: "OrderedDict[int, str]" = OrderedDict()
        self._preview_files: "OrderedDict[str, str]" = OrderedDict()
        self._token_seq = 0
        self.preview: Optional[Dict[str, Any]] = None
        self.preview_error = ""

        self._fonts: Optional[List[str]] = None
        self._ai_connected = False
        self._ai_version = ""
        self.notice = ""
        self.has_winrar = bool(find_rar_executable())
        self.has_pywin32 = getattr(_bridge_mod, "win32com", None) is not None

        # --- Worker / COM ---
        self._cmd_queue: "queue.Queue[Optional[Dict[str, Any]]]" = queue.Queue()
        self._stop_thread = False
        self._pause_event = threading.Event()
        self._pause_event.set()  # set = đang chạy, clear = yêu cầu tạm dừng
        self._cancel_batch = False
        self._is_batch_active = False
        self._paused_batch: Optional[Dict[str, Any]] = None
        self.bridge: Optional[IllustratorBridge] = None

        self.font_manager = FontManager()

        self._worker = threading.Thread(
            target=self._worker_loop, name="design-illustrator-worker", daemon=True
        )
        self._worker.start()

    # ------------------------------------------------------------------
    # Khởi tạo / dọn dẹp
    # ------------------------------------------------------------------
    def _prepare_workspace(self) -> None:
        for path in (self.work_dir,):
            if os.path.isdir(path):
                shutil.rmtree(path, ignore_errors=True)
        for path in (self.uploads_dir, self.previews_dir, self.output_dir, self.staging_root):
            os.makedirs(path, exist_ok=True)

    def _new_idle_job(self) -> Dict[str, Any]:
        return {
            "status": "idle",
            "mode": "",
            "completed": 0,
            "total": 0,
            "success_count": 0,
            "error_count": 0,
            "cursor": 0,
            "packing_rar": False,
            "stopping": False,
            "started_at": 0.0,
            "finished_at": 0.0,
            "message": "",
            "error": "",
            "rar_error": "",
            "results": {},
            "logs": [],
        }

    def _is_job_active_locked(self) -> bool:
        return self.job.get("status") in ("running", "paused")

    def _is_job_active(self) -> bool:
        with self._state_lock:
            return self._is_job_active_locked()

    def _require_inactive_locked(self, action: str) -> None:
        if self._is_job_active_locked():
            raise DesignError(
                f"Không thể {action} khi tác vụ hàng loạt đang chạy hoặc tạm dừng. "
                "Vui lòng Tiếp tục và hoàn tất, hoặc nhấn Dừng trước.",
                409,
                "JOB_ACTIVE",
            )

    # ------------------------------------------------------------------
    # Worker thread
    # ------------------------------------------------------------------
    def _worker_loop(self) -> None:
        if pythoncom is not None:
            try:
                pythoncom.CoInitialize()
            except Exception:
                pass
        self.bridge = IllustratorBridge(self.scripts_dir, self.ascii_root)
        try:
            cleanup_ascii_temp_root(self.ascii_root)
        except Exception:
            pass
        try:
            while not self._stop_thread:
                try:
                    cmd = self._cmd_queue.get(timeout=0.2)
                except queue.Empty:
                    continue
                if cmd is None:
                    break
                ctype = cmd.get("type")
                args = cmd.get("args") or {}
                fut: Optional[Future] = cmd.get("future")
                try:
                    if ctype == "open":
                        res = self.bridge.open_working_copy(args["ai_path"])
                        try:
                            res["illustratorVersion"] = str(getattr(self.bridge.app, "Version", "") or "")
                        except Exception:
                            res["illustratorVersion"] = ""
                    elif ctype == "preview":
                        res = self._worker_render_preview(args)
                    elif ctype == "update_text":
                        res = self.bridge.update_text(args["ref"], args["props"])
                    elif ctype == "fonts":
                        names = self.bridge.get_installed_font_names()
                        try:
                            ver = str(getattr(self.bridge.app, "Version", "") or "")
                        except Exception:
                            ver = ""
                        res = {"names": sorted(names, key=lambda s: s.lower()), "version": ver}
                    elif ctype == "close_document":
                        self.bridge.close_working_copy()
                        res = True
                    elif ctype == "run_batch":
                        try:
                            self._worker_execute_batch(args)
                        except BaseException as exc:  # noqa: BLE001
                            self._handle_batch_crash(exc)
                        res = True
                    elif ctype == "resume_batch":
                        state = self._paused_batch
                        self._paused_batch = None
                        if state is not None:
                            try:
                                self._worker_execute_batch({"_resume_state": state})
                            except BaseException as exc:  # noqa: BLE001
                                self._handle_batch_crash(exc)
                        res = True
                    else:
                        raise ValueError(f"Lệnh không hợp lệ: {ctype}")
                    if fut is not None and not fut.done():
                        fut.set_result(res)
                except BaseException as exc:  # noqa: BLE001
                    if fut is not None and not fut.done():
                        fut.set_exception(exc)
                    else:
                        logger.exception("Lỗi khi xử lý lệnh %s", ctype)
                finally:
                    self._cmd_queue.task_done()
        finally:
            state = self._paused_batch
            self._paused_batch = None
            if state:
                self._cleanup_batch_dirs(state.get("staging_dir") or "", state.get("scratch_root") or "")
            try:
                if self.bridge is not None:
                    self.bridge.close_working_copy()
            except Exception:
                pass
            if pythoncom is not None:
                try:
                    pythoncom.CoUninitialize()
                except Exception:
                    pass

    def _submit(self, ctype: str, args: Optional[Dict[str, Any]] = None, timeout: float = 180.0) -> Any:
        if not self._worker.is_alive():
            raise DesignError(
                "Tiến trình xử lý Illustrator không còn hoạt động. Vui lòng khởi động lại backend Design.",
                503,
                "WORKER_DEAD",
            )
        fut: Future = Future()
        self._cmd_queue.put({"type": ctype, "args": args or {}, "future": fut})
        try:
            return fut.result(timeout=timeout)
        except FuturesTimeoutError as exc:
            raise DesignError(
                "Illustrator phản hồi quá lâu. Vui lòng kiểm tra cửa sổ Adobe Illustrator rồi thử lại.",
                504,
                "TIMEOUT",
            ) from exc

    def _call_worker(self, ctype: str, args: Optional[Dict[str, Any]] = None, timeout: float = 180.0) -> Any:
        try:
            return self._submit(ctype, args, timeout=timeout)
        except IllustratorError as exc:
            raise DesignError(str(exc), 502, getattr(exc, "error_code", "AI_ERROR")) from exc
        except DesignError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise DesignError(f"Lỗi xử lý Illustrator: {exc}", 500, "WORKER_ERROR") from exc

    def shutdown(self) -> None:
        self._stop_thread = True
        self._cancel_batch = True
        self._pause_event.set()
        try:
            self._cmd_queue.put_nowait(None)
        except Exception:
            pass
        try:
            if self._worker.is_alive():
                self._worker.join(timeout=15)
        except Exception:
            pass

    # ------------------------------------------------------------------
    # Worker: render preview
    # ------------------------------------------------------------------
    def _worker_render_preview(self, args: Dict[str, Any]) -> str:
        row_idx = int(args.get("row_index", -1))
        mappings = args.get("mappings") or {}
        student_data = args.get("student_data")
        ppi = int(args.get("ppi", EXCEL_PREVIEW_PPI))
        restore_items = args.get("restore") or []
        bridge = self.bridge

        if row_idx >= 0 and mappings and student_data:
            bridge.process_batch(mappings, [student_data], do_export=False)
        elif row_idx < 0 and restore_items:
            # Trả nội dung placeholder gốc cho các TextFrame đã liên kết để ảnh
            # "Mẫu gốc" không bị dính dữ liệu sinh viên vừa xem trước.
            for item in restore_items:
                try:
                    ref = item["ref"]
                    props: Dict[str, Any] = {"contents": item.get("contents", "")}
                    for extra_key in ("justification", "fontSize", "left", "top", "tracking", "colorRgb"):
                        if item.get(extra_key) is not None:
                            props[extra_key] = item[extra_key]
                    bridge.update_text(ref, props)
                except Exception:
                    pass

        scratch_dir = tempfile.mkdtemp(prefix=f"pv_{row_idx}_", dir=self.ascii_root)
        try:
            fallback_path = os.path.join(scratch_dir, "preview.png")
            returned = bridge.export_preview(fallback_path, ppi=ppi, export_dir=scratch_dir)
            png_path = find_exported_png(scratch_dir)
            if not png_path and returned and os.path.isfile(returned) and os.path.getsize(returned) > 0:
                png_path = returned
            if not png_path:
                raise IllustratorError("Không tạo được ảnh xem trước PNG.", "PREVIEW_FAILED")
            self._token_seq += 1
            dest = os.path.abspath(
                os.path.join(
                    self.previews_dir,
                    f"preview_{self._token_seq}_{int(time.time() * 1000)}.png",
                )
            )
            try:
                move_file_replace(png_path, dest)
            except OSError as exc:
                raise IllustratorError(f"Không lưu được ảnh xem trước: {exc}", "PREVIEW_FAILED") from exc
            return dest
        finally:
            shutil.rmtree(scratch_dir, ignore_errors=True)

    # ------------------------------------------------------------------
    # Preview state helpers (gọi khi đang giữ _op_lock)
    # ------------------------------------------------------------------
    def _invalidate_preview_locked(self) -> None:
        self._preview_gen += 1
        for path in list(self._preview_cache.values()):
            safe_remove_file(path)
        self._preview_cache.clear()
        self._preview_files.clear()
        self.preview = None
        self.preview_error = ""

    def _register_preview_token_locked(self, path: str, row_index: int, label: str) -> None:
        self._token_seq += 1
        token = f"p{self._preview_gen}_{self._token_seq}"
        self._preview_files[token] = path
        while len(self._preview_files) > 30:
            self._preview_files.popitem(last=False)
        self.preview = {
            "token": token,
            "row_index": row_index,
            "label": label,
            "ts": time.time(),
        }

    def _render_preview_locked(self, row_index: int) -> None:
        if not self.document:
            raise DesignError("Vui lòng nhập file Illustrator (.ai) trước.", 400, "NO_DOCUMENT")
        if row_index < -1 or row_index >= len(self.students):
            raise DesignError("Không tìm thấy sinh viên cần xem trước.", 400, "BAD_ROW")
        if row_index >= 0:
            if not self.mapping_cfg.any_linked():
                raise DesignError(
                    "Vui lòng liên kết ít nhất 1 trường (Họ và tên, MSSV hoặc Lớp) với cột Excel "
                    "và vùng chữ trên ảnh xem trước.",
                    400,
                    "NO_MAPPING",
                )
            st = self.students[row_index]
            label = f"Xem trước: {st.name} ({st.mssv})"
        else:
            label = f"Mẫu gốc: {self.ai_source_name}"

        cached = self._preview_cache.get(row_index)
        if cached and os.path.isfile(cached):
            self._preview_cache.move_to_end(row_index)
            self.preview_error = ""
            self._register_preview_token_locked(cached, row_index, label)
            return

        mappings_jsx = self.mapping_cfg.to_jsx_mappings()
        if row_index >= 0:
            st = self.students[row_index]
            student_data = {
                "rowIndex": row_index,
                "name": st.name,
                "mssv": st.mssv,
                "lop": st.lop,
                "autoShrinkName": bool(self.auto_shrink_name),
                "minFontSize": float(self.min_font_size),
            }
            restore: List[Dict[str, Any]] = []
            ppi = STUDENT_PREVIEW_PPI
        else:
            student_data = None
            ppi = EXCEL_PREVIEW_PPI
            restore = []
            for key in FIELD_ORDER:
                fm = self.mapping_cfg.fields.get(key)
                if fm and fm.linked and fm.text_frame:
                    restore.append(
                        {
                            "ref": fm.text_frame.to_jsx_ref(),
                            "contents": fm.text_frame.contents,
                            "justification": fm.text_frame.justification,
                            "fontSize": fm.text_frame.font_size,
                            "left": fm.text_frame.left,
                            "top": fm.text_frame.top,
                            "tracking": fm.text_frame.tracking,
                            "colorRgb": fm.text_frame.color_rgb,
                        }
                    )

        path = self._call_worker(
            "preview",
            {
                "row_index": row_index,
                "mappings": mappings_jsx,
                "student_data": student_data,
                "ppi": ppi,
                "restore": restore,
            },
            timeout=240.0,
        )
        self._mark_connected()
        self._preview_cache[row_index] = path
        self._preview_cache.move_to_end(row_index)
        while len(self._preview_cache) > PREVIEW_CACHE_LIMIT:
            _old_row, old_path = self._preview_cache.popitem(last=False)
            safe_remove_file(old_path)
        self.preview_error = ""
        self._register_preview_token_locked(path, row_index, label)

    def _try_preview_locked(self, row_index: int) -> None:
        try:
            self._render_preview_locked(row_index)
        except DesignError as exc:
            self.preview = None
            self.preview_error = str(exc)
        except Exception as exc:  # noqa: BLE001
            self.preview = None
            self.preview_error = f"Không tạo được ảnh xem trước: {exc}"

    def _mark_connected(self, version: str = "") -> None:
        self._ai_connected = True
        if version:
            self._ai_version = version

    # ------------------------------------------------------------------
    # Public read API
    # ------------------------------------------------------------------
    def get_preview_path(self, token: str) -> Optional[str]:
        with self._state_lock:
            return self._preview_files.get(token)

    def get_rar(self) -> Optional[Dict[str, Any]]:
        with self._state_lock:
            if not self.rar_info:
                return None
            path = self.rar_info.get("path", "")
            if not path or not os.path.isfile(path):
                return None
            return {
                "filename": self.rar_info.get("filename", ""),
                "size": os.path.getsize(path),
                "mtime": os.path.getmtime(path),
                "path": path,
            }

    def _serialize_student_locked(self, idx: int) -> Dict[str, Any]:
        st = self.students[idx]
        res = self.job.get("results", {}).get(str(idx))
        status = res["status"] if res else st.status
        return {
            "row_index": st.row_index,
            "excel_row": st.excel_row,
            "name": st.name,
            "mssv": st.mssv,
            "lop": st.lop,
            "has_missing_data": bool(st.has_missing_data),
            "is_duplicate_mssv": bool(st.is_duplicate_mssv),
            "base_status": st.status,
            "status": status,
            "output": (res or {}).get("output", ""),
            "error": (res or {}).get("error", ""),
        }

    def get_students(self) -> Dict[str, Any]:
        with self._state_lock:
            return {
                "ok": True,
                "students_rev": self.students_rev,
                "students": [self._serialize_student_locked(i) for i in range(len(self.students))],
            }

    def _job_snapshot_locked(self) -> Dict[str, Any]:
        job = self.job
        rar = None
        if self.rar_info:
            path = self.rar_info.get("path", "")
            if path and os.path.isfile(path):
                rar = {
                    "filename": self.rar_info.get("filename", ""),
                    "size": os.path.getsize(path),
                    "mtime": os.path.getmtime(path),
                }
        snap = {
            "status": job.get("status", "idle"),
            "mode": job.get("mode", ""),
            "completed": job.get("completed", 0),
            "total": job.get("total", 0),
            "success_count": job.get("success_count", 0),
            "error_count": job.get("error_count", 0),
            "cursor": job.get("cursor", 0),
            "packing_rar": bool(job.get("packing_rar", False)),
            "stopping": bool(job.get("stopping", False)),
            "started_at": job.get("started_at", 0.0),
            "finished_at": job.get("finished_at", 0.0),
            "message": job.get("message", ""),
            "error": job.get("error", ""),
            "rar_error": job.get("rar_error", ""),
            "results": dict(job.get("results", {})),
            "logs": list(job.get("logs", [])),
            "rar": rar,
            "active": job.get("status") in ("running", "paused"),
        }
        return snap

    def get_state(self) -> Dict[str, Any]:
        with self._state_lock:
            if self.document:
                doc = {
                    "opened": True,
                    "name": self.document.get("documentName", ""),
                    "source_name": self.ai_source_name,
                    "active_artboard_index": self.document.get("activeArtboardIndex", 0),
                    "artboards": self.document.get("artboards", []),
                    "layers": self.document.get("layers", []),
                    "frames": [f.to_dict() for f in self.document.get("frames", [])],
                }
            else:
                doc = {
                    "opened": False,
                    "name": "",
                    "source_name": "",
                    "active_artboard_index": 0,
                    "artboards": [],
                    "layers": [],
                    "frames": [],
                }
            if self.excel:
                excel = {
                    "loaded": True,
                    "name": self.excel.get("name", ""),
                    "sheets": list(self.excel.get("sheets", [])),
                    "sheet": self.excel.get("sheet", ""),
                    "headers": list(self.excel.get("headers", [])),
                    "detected": dict(self.excel.get("detected", {})),
                    "raw_count": len(self.raw_rows),
                }
            else:
                excel = {
                    "loaded": False,
                    "name": "",
                    "sheets": [],
                    "sheet": "",
                    "headers": [],
                    "detected": {},
                    "raw_count": 0,
                }

            valid = sum(1 for s in self.students if not s.has_missing_data)
            missing = sum(1 for s in self.students if s.has_missing_data)
            duplicates = sum(1 for s in self.students if s.is_duplicate_mssv)
            mappings = {k: fm.to_dict() for k, fm in self.mapping_cfg.fields.items()}
            return {
                "ok": True,
                "students_rev": self.students_rev,
                "illustrator": {
                    "connected": bool(self._ai_connected),
                    "version": self._ai_version,
                    "document_open": bool(self.document),
                },
                "document": doc,
                "excel": excel,
                "mappings": mappings,
                "settings": {
                    "auto_shrink_name": bool(self.auto_shrink_name),
                    "min_font_size": float(self.min_font_size),
                    "batch_size": int(self.batch_size),
                },
                "students_summary": {
                    "total": len(self.students),
                    "valid": valid,
                    "missing": missing,
                    "duplicates": duplicates,
                },
                "job": self._job_snapshot_locked(),
                "preview": dict(self.preview) if self.preview else None,
                "preview_error": self.preview_error,
                "fonts": {"loaded": self._fonts is not None, "count": len(self._fonts or [])},
                "notice": self.notice,
                "env": {
                    "winrar": bool(self.has_winrar),
                    "pywin32": bool(self.has_pywin32),
                    "preview_generation": self._preview_gen,
                },
            }

    # ------------------------------------------------------------------
    # Mapping / students helpers (gọi khi đang giữ _op_lock)
    # ------------------------------------------------------------------
    def _doc_frames_locked(self) -> List[TextFrameRef]:
        if not self.document:
            return []
        return list(self.document.get("frames", []))

    def _rebuild_students_locked(self) -> None:
        if not self.excel:
            self.students = []
            self.students_rev += 1
            return
        fields = self.mapping_cfg.fields
        c_name = fields["name"].excel_column
        c_mssv = fields["mssv"].excel_column
        c_lop = fields["lop"].excel_column
        required_fields = {k for k, fm in fields.items() if fm.is_valid()}
        if not required_fields:
            required_fields = {k for k, fm in fields.items() if fm.excel_column}
        for k in ("name", "mssv"):
            if fields[k].excel_column:
                required_fields.add(k)
        self.students = ExcelReader.build_student_records(
            self.raw_rows, c_name, c_mssv, c_lop, required_fields=required_fields
        )
        self.students_rev += 1

    def _reset_job_locked(self) -> None:
        self.job = self._new_idle_job()

    def _require_idle_job_locked(self) -> None:
        if self._is_job_active_locked():
            raise DesignError(
                "Không thể thay đổi dữ liệu nguồn hoặc liên kết khi tác vụ hàng loạt đang chạy.",
                409,
                "JOB_ACTIVE",
            )

    def _apply_excel_columns_locked(self, headers: List[str]) -> None:
        detected = ExcelReader.detect_columns(headers)
        fields = self.mapping_cfg.fields
        for key in FIELD_ORDER:
            fm = fields.get(key)
            if fm is None:
                continue
            existing = fm.excel_column
            if existing and existing in headers:
                col = existing
            else:
                det = detected.get(key, "")
                col = det if det in headers else ""
            fm.excel_column = col

    # ------------------------------------------------------------------
    # Public operations: reset / AI / Excel
    # ------------------------------------------------------------------
    def reset(self) -> Dict[str, Any]:
        with self._op_lock:
            with self._state_lock:
                self._require_inactive_locked("thực hiện thao tác")
            try:
                self._call_worker("close_document", {}, timeout=60.0)
            except DesignError:
                pass
            with self._state_lock:
                self._invalidate_preview_locked()
                self.ai_source_name = ""
                self.document = None
                self.excel = None
                self.raw_rows = []
                self.mapping_cfg = MappingConfig()
                self.students = []
                self.students_rev += 1
                self.auto_shrink_name = True
                self.min_font_size = 10.0
                self.batch_size = 10
                self.job = self._new_idle_job()
                self.rar_info = None
                self.notice = ""
                self.preview_error = ""
                self._ai_connected = False
                self._ai_version = ""
            for folder in (self.uploads_dir, self.output_dir, self.staging_root, self.previews_dir):
                if os.path.isdir(folder):
                    for name in os.listdir(folder):
                        target = os.path.join(folder, name)
                        try:
                            if os.path.isdir(target):
                                shutil.rmtree(target, ignore_errors=True)
                            else:
                                os.remove(target)
                        except OSError:
                            pass
            return self.get_state()

    def open_ai(self, ai_path: str, original_name: str) -> Dict[str, Any]:
        with self._op_lock:
            with self._state_lock:
                self._require_inactive_locked("thực hiện thao tác")
                # Tài liệu mới: bỏ toàn bộ liên kết vùng chữ cũ (giữ cột Excel).
                for key in FIELD_ORDER:
                    fm = self.mapping_cfg.fields[key]
                    fm.text_frame = None
                    fm.linked = False
                    fm.alignment = ""
                    fm.scan_bounds = None
                self._reset_job_locked()
                self._invalidate_preview_locked()
                self.document = None
                self.ai_source_name = original_name
                self.notice = f"Đang mở bản sao làm việc của {original_name}..."
                self.preview_error = ""

            try:
                doc_info = self._call_worker("open", {"ai_path": ai_path}, timeout=300.0)
            except Exception:
                with self._state_lock:
                    self.notice = ""
                    self.ai_source_name = ""
                raise
            version = str(doc_info.pop("illustratorVersion", "") or "")
            raw_tfs = doc_info.get("textFrames", []) or []
            frames = [TextFrameRef.from_jsx(t) for t in raw_tfs]
            with self._state_lock:
                self._mark_connected(version)
                self.document = {
                    "documentName": str(doc_info.get("documentName", "") or ""),
                    "activeArtboardIndex": int(doc_info.get("activeArtboardIndex", 0) or 0),
                    "artboardRect": list(doc_info.get("artboardRect", []) or []),
                    "artboards": list(doc_info.get("artboards", []) or []),
                    "layers": list(doc_info.get("layers", []) or []),
                    "frames": frames,
                }
                self.ai_source_name = original_name or os.path.basename(ai_path)
                self._rebuild_students_locked()
                self.notice = ""
                self._try_preview_locked(-1)
            return self.get_state()

    def open_excel(self, xlsx_path: str, original_name: str) -> Dict[str, Any]:
        with self._op_lock:
            with self._state_lock:
                self._require_inactive_locked("thực hiện thao tác")
            try:
                sheets = ExcelReader.get_sheet_names(xlsx_path)
            except Exception as exc:  # noqa: BLE001
                raise DesignError(f"Không đọc được file Excel: {exc}", 400, "EXCEL_ERROR") from exc
            if not sheets:
                raise DesignError("File Excel không có sheet nào.", 400, "EXCEL_ERROR")
            with self._state_lock:
                current_sheet = self.excel.get("sheet", "") if self.excel else ""
            target = current_sheet if current_sheet in sheets else sheets[0]
            try:
                headers, raw_rows = ExcelReader.read_sheet(xlsx_path, target)
            except Exception as exc:  # noqa: BLE001
                raise DesignError(f"Không đọc được dữ liệu sheet '{target}': {exc}", 400, "EXCEL_ERROR") from exc
            with self._state_lock:
                self.raw_rows = raw_rows
                self.excel = {
                    "name": original_name or os.path.basename(xlsx_path),
                    "sheets": sheets,
                    "sheet": target,
                    "headers": headers,
                    "detected": ExcelReader.detect_columns(headers),
                }
                self._apply_excel_columns_locked(headers)
                self._reset_job_locked()
                self._rebuild_students_locked()
                self._invalidate_preview_locked()
                if self.document:
                    self._try_preview_locked(-1)
            return self.get_state()

    def select_sheet(self, sheet_name: str) -> Dict[str, Any]:
        with self._op_lock:
            with self._state_lock:
                self._require_inactive_locked("thực hiện thao tác")
                if not self.excel:
                    raise DesignError("Vui lòng nhập file Excel (.xlsx) trước.", 400, "NO_EXCEL")
                if sheet_name not in self.excel.get("sheets", []):
                    raise DesignError(f"Không tìm thấy sheet '{sheet_name}' trong file Excel.", 400, "BAD_SHEET")
                xlsx_path = os.path.join(self.uploads_dir, "students.xlsx")
                if not os.path.isfile(xlsx_path):
                    raise DesignError("File Excel đã tải lên không còn tồn tại. Vui lòng nhập lại file Excel.", 400, "EXCEL_MISSING")
                try:
                    headers, raw_rows = ExcelReader.read_sheet(xlsx_path, sheet_name)
                except Exception as exc:  # noqa: BLE001
                    raise DesignError(f"Không đọc được dữ liệu sheet '{sheet_name}': {exc}", 400, "EXCEL_ERROR") from exc
                self.raw_rows = raw_rows
                self.excel["sheet"] = sheet_name
                self.excel["headers"] = headers
                self.excel["detected"] = ExcelReader.detect_columns(headers)
                self._apply_excel_columns_locked(headers)
                self._reset_job_locked()
                self._rebuild_students_locked()
                self._invalidate_preview_locked()
                if self.document:
                    self._try_preview_locked(-1)
            return self.get_state()

    # ------------------------------------------------------------------
    # Public operations: mapping / text
    # ------------------------------------------------------------------
    def set_column(self, field_key: str, column: str) -> Dict[str, Any]:
        if field_key not in FIELD_ORDER:
            raise DesignError("Trường dữ liệu không hợp lệ.", 400, "BAD_FIELD")
        with self._op_lock:
            with self._state_lock:
                self._require_inactive_locked("thực hiện thao tác")
                if not self.excel:
                    raise DesignError("Vui lòng nhập file Excel (.xlsx) trước.", 400, "NO_EXCEL")
                col = str(column or "")
                if col and col not in self.excel.get("headers", []):
                    raise DesignError("Cột Excel không tồn tại trong sheet hiện tại.", 400, "BAD_COLUMN")
                self.mapping_cfg.fields[field_key].excel_column = col
                self._reset_job_locked()
                self._rebuild_students_locked()
                self._invalidate_preview_locked()
                if self.document:
                    self._try_preview_locked(-1)
            return self.get_state()

    def link_frame(self, field_key: str, frame_index: int) -> Tuple[Dict[str, Any], List[str]]:
        if field_key not in FIELD_ORDER:
            raise DesignError("Trường dữ liệu không hợp lệ.", 400, "BAD_FIELD")
        with self._op_lock:
            with self._state_lock:
                self._require_inactive_locked("thực hiện thao tác")
                if not self.document:
                    raise DesignError("Vui lòng nhập file Illustrator (.ai) trước.", 400, "NO_DOCUMENT")
                frames = self._doc_frames_locked()
                try:
                    idx = int(frame_index)
                except (TypeError, ValueError) as exc:
                    raise DesignError("Vùng chữ không hợp lệ.", 400, "BAD_FRAME") from exc
                if idx < 0 or idx >= len(frames):
                    raise DesignError("Không tìm thấy vùng chữ trong tài liệu hiện tại.", 400, "BAD_FRAME")
                frame = frames[idx]
                ident = frame_identity(frame)
                unlinked_labels: List[str] = []
                for other_key in FIELD_ORDER:
                    if other_key == field_key:
                        continue
                    other_fm = self.mapping_cfg.fields[other_key]
                    if other_fm.text_frame is None:
                        continue
                    if frame_identity(other_fm.text_frame) == ident or same_text_frame(other_fm.text_frame, frame):
                        other_fm.text_frame = None
                        other_fm.linked = False
                        unlinked_labels.append(other_fm.display_label)
                fm = self.mapping_cfg.fields[field_key]
                tf_copy = TextFrameRef.from_dict(frame.to_dict())
                # Giữ căn lề đã chọn trước đó (nếu có); nếu chưa có thì dùng căn lề gốc của TextFrame.
                if not fm.alignment:
                    fm.alignment = ""
                fm.text_frame = tf_copy
                fm.linked = True
                warnings: List[str] = []
                ok_vn, warn_msg = self.font_manager.check_font_vietnamese_support(tf_copy.font_name)
                if not ok_vn and warn_msg:
                    warnings.append(warn_msg)
                self._reset_job_locked()
                self._rebuild_students_locked()
                self._invalidate_preview_locked()
                self._try_preview_locked(-1)
            return self.get_state(), warnings

    def unlink_frame(self, field_key: str) -> Dict[str, Any]:
        if field_key not in FIELD_ORDER:
            raise DesignError("Trường dữ liệu không hợp lệ.", 400, "BAD_FIELD")
        with self._op_lock:
            with self._state_lock:
                self._require_inactive_locked("thực hiện thao tác")
                fm = self.mapping_cfg.fields[field_key]
                fm.text_frame = None
                fm.linked = False
                fm.alignment = ""
                fm.scan_bounds = None
                self._reset_job_locked()
                self._rebuild_students_locked()
                self._invalidate_preview_locked()
                if self.document:
                    self._try_preview_locked(-1)
            return self.get_state()

    def auto_detect(self) -> Tuple[Dict[str, Any], Dict[str, Any]]:
        with self._op_lock:
            with self._state_lock:
                self._require_inactive_locked("thực hiện thao tác")
                if not self.document:
                    raise DesignError("Vui lòng nhập file Illustrator (.ai) trước.", 400, "NO_DOCUMENT")
                frames = self._doc_frames_locked()
                result = detect_text_frames(frames, min_score=65)
                applied: List[str] = []
                used_idents = set()
                for key in FIELD_ORDER:
                    fm = self.mapping_cfg.fields[key]
                    if fm.linked and fm.text_frame:
                        used_idents.add(frame_identity(fm.text_frame))
                for key in FIELD_ORDER:
                    fm = self.mapping_cfg.fields[key]
                    if fm.linked and fm.text_frame:
                        continue
                    cand = result.assigned.get(key)
                    if cand is None:
                        continue
                    ident = frame_identity(cand)
                    if ident in used_idents:
                        continue
                    fm.text_frame = TextFrameRef.from_dict(cand.to_dict())
                    fm.linked = True
                    if not fm.alignment:
                        fm.alignment = ""
                    used_idents.add(ident)
                    applied.append(FIELD_LABELS[key])
                ambiguous_labels = [
                    FIELD_LABELS[k] for k in FIELD_ORDER if k in result.ambiguous and not (
                        self.mapping_cfg.fields[k].linked and self.mapping_cfg.fields[k].text_frame
                    )
                ]
                if applied:
                    self._reset_job_locked()
                    self._rebuild_students_locked()
                    self._invalidate_preview_locked()
                    self._try_preview_locked(-1)
                    msg = "Đã nhận diện & liên kết vùng chữ: " + ", ".join(applied) + "."
                    if ambiguous_labels:
                        msg += " Cần chọn thủ công: " + ", ".join(ambiguous_labels) + "."
                else:
                    msg = "Không nhận diện được vùng chữ tự động."
                    if ambiguous_labels:
                        msg += " Vùng chữ chưa rõ ràng cho: " + ", ".join(ambiguous_labels) + "."
                    msg += " Hãy kéo khung bao quanh vùng chữ trên ảnh xem trước để liên kết thủ công."
                info = {
                    "applied": applied,
                    "ambiguous": ambiguous_labels,
                    "message": msg,
                }
            return self.get_state(), info

    def update_mapping(self, field_key: str, alignment: Any = None, scan_bounds: Any = "KEEP") -> Dict[str, Any]:
        if field_key not in FIELD_ORDER:
            raise DesignError("Trường dữ liệu không hợp lệ.", 400, "BAD_FIELD")
        with self._op_lock:
            with self._state_lock:
                self._require_inactive_locked("thực hiện thao tác")
                fm = self.mapping_cfg.fields[field_key]
                changed = False
                if alignment is not None:
                    align = str(alignment or "").upper().strip()
                    if align != "" and align not in ALLOWED_ALIGNMENTS:
                        raise DesignError("Kiểu căn lề không hợp lệ.", 400, "BAD_ALIGNMENT")
                    fm.alignment = align
                    changed = True
                if scan_bounds != "KEEP":
                    if scan_bounds is None or scan_bounds == []:
                        fm.scan_bounds = None
                        changed = True
                    else:
                        if not isinstance(scan_bounds, (list, tuple)) or len(scan_bounds) != 4:
                            raise DesignError("Vùng quét ô giới hạn không hợp lệ.", 400, "BAD_SCAN_BOUNDS")
                        try:
                            vals = [float(v) for v in scan_bounds]
                        except (TypeError, ValueError) as exc:
                            raise DesignError("Vùng quét ô giới hạn không hợp lệ.", 400, "BAD_SCAN_BOUNDS") from exc
                        x0, x1 = sorted((_clamp(vals[0], 0.0, 1.0), _clamp(vals[2], 0.0, 1.0)))
                        y0, y1 = sorted((_clamp(vals[1], 0.0, 1.0), _clamp(vals[3], 0.0, 1.0)))
                        if (x1 - x0) < 0.002 or (y1 - y0) < 0.002:
                            raise DesignError("Khung quét ô giới hạn quá nhỏ. Vui lòng kéo khung lớn hơn.", 400, "BAD_SCAN_BOUNDS")
                        fm.scan_bounds = [x0, y0, x1, y1]
                        changed = True
                if changed and self.document:
                    prev_row = self.preview.get("row_index", -1) if self.preview else -1
                    self._invalidate_preview_locked()
                    self._try_preview_locked(prev_row if prev_row is not None else -1)
            return self.get_state()

    def _sanitize_text_props(self, raw: Any) -> Dict[str, Any]:
        if not isinstance(raw, dict):
            raise DesignError("Thiếu thông tin chỉnh sửa văn bản.", 400, "BAD_PROPS")
        props: Dict[str, Any] = {}
        if "contents" in raw:
            props["contents"] = str(raw.get("contents") if raw.get("contents") is not None else "")[:2000]
        if "fontName" in raw and raw.get("fontName"):
            props["fontName"] = str(raw.get("fontName")).strip()[:200]
        if "fontSize" in raw:
            try:
                size = float(raw.get("fontSize"))
            except (TypeError, ValueError) as exc:
                raise DesignError("Kích thước chữ không hợp lệ.", 400, "BAD_PROPS") from exc
            if not (1.0 <= size <= 1000.0):
                raise DesignError("Kích thước chữ phải nằm trong khoảng 1 – 1000 pt.", 400, "BAD_PROPS")
            props["fontSize"] = size
        if "colorRgb" in raw:
            rgb = raw.get("colorRgb")
            if not isinstance(rgb, (list, tuple)) or len(rgb) != 3:
                raise DesignError("Màu sắc không hợp lệ.", 400, "BAD_PROPS")
            try:
                props["colorRgb"] = [int(round(_clamp(float(v), 0.0, 255.0))) for v in rgb]
            except (TypeError, ValueError) as exc:
                raise DesignError("Màu sắc không hợp lệ.", 400, "BAD_PROPS") from exc
        if "justification" in raw:
            just = str(raw.get("justification") or "").upper().strip()
            if just not in ALLOWED_ALIGNMENTS:
                raise DesignError("Kiểu căn lề không hợp lệ.", 400, "BAD_PROPS")
            props["justification"] = just
        for key in ("left", "top"):
            if key in raw:
                try:
                    val = float(raw.get(key))
                except (TypeError, ValueError) as exc:
                    raise DesignError("Vị trí chữ không hợp lệ.", 400, "BAD_PROPS") from exc
                if not (-100000.0 <= val <= 100000.0):
                    raise DesignError("Vị trí chữ nằm ngoài phạm vi cho phép.", 400, "BAD_PROPS")
                props[key] = val
        if "tracking" in raw:
            try:
                tr = float(raw.get("tracking"))
            except (TypeError, ValueError) as exc:
                raise DesignError("Khoảng cách ký tự không hợp lệ.", 400, "BAD_PROPS") from exc
            if not (-1000.0 <= tr <= 2000.0):
                raise DesignError("Khoảng cách ký tự phải nằm trong khoảng -1000 – 2000.", 400, "BAD_PROPS")
            props["tracking"] = tr
        if not props:
            raise DesignError("Không có thay đổi nào để áp dụng.", 400, "BAD_PROPS")
        return props

    def update_text(self, field_key: str, raw_props: Any) -> Dict[str, Any]:
        if field_key not in FIELD_ORDER:
            raise DesignError("Trường dữ liệu không hợp lệ.", 400, "BAD_FIELD")
        props = self._sanitize_text_props(raw_props)
        with self._op_lock:
            with self._state_lock:
                # Cho phép chỉnh sửa khi đang tạm dừng (giống ứng dụng desktop).
                if self._is_job_active_locked() and self.job.get("status") != "paused":
                    raise DesignError(
                        "Vui lòng tạm dừng tác vụ hàng loạt để chỉnh sửa văn bản.",
                        409,
                        "JOB_ACTIVE",
                    )
                if not self.document:
                    raise DesignError("Vui lòng nhập file Illustrator (.ai) trước.", 400, "NO_DOCUMENT")
                fm = self.mapping_cfg.fields[field_key]
                if not (fm.linked and fm.text_frame):
                    raise DesignError("Trường này chưa liên kết với vùng chữ nào.", 400, "NOT_LINKED")
                ref = fm.text_frame.to_jsx_ref()
                prev_row = self.preview.get("row_index", -1) if self.preview else -1

            res = self._call_worker("update_text", {"ref": ref, "props": props}, timeout=60.0)
            self._mark_connected()
            tf_data = res.get("textFrame") or {}
            new_tf = TextFrameRef.from_jsx(tf_data)

            with self._state_lock:
                fm = self.mapping_cfg.fields[field_key]
                fm.text_frame = new_tf
                if "justification" in props:
                    fm.alignment = props["justification"]
                # Cập nhật lại danh sách TextFrame của tài liệu để bounds luôn mới.
                if self.document:
                    frames: List[TextFrameRef] = self.document.get("frames", [])
                    for i, fr in enumerate(frames):
                        if same_text_frame(fr, new_tf) or (
                            new_tf.uuid and fr.uuid and fr.uuid == new_tf.uuid
                        ) or (fr.frame_index == new_tf.frame_index and fr.layer_name == new_tf.layer_name and fr.name == new_tf.name):
                            frames[i] = TextFrameRef.from_dict(new_tf.to_dict())
                            break
                self._invalidate_preview_locked()
                self._try_preview_locked(prev_row if prev_row is not None else -1)
            return self.get_state()

    def get_fonts(self) -> Dict[str, Any]:
        with self._op_lock:
            with self._state_lock:
                if self._fonts is not None:
                    return {"ok": True, "fonts": list(self._fonts), "state": self.get_state()}
                if self._is_job_active_locked() and self.job.get("status") != "paused":
                    raise DesignError(
                        "Không thể tải danh sách font khi tác vụ hàng loạt đang chạy. Vui lòng tạm dừng trước.",
                        409,
                        "JOB_ACTIVE",
                    )
            res = self._call_worker("fonts", {}, timeout=180.0)
            names = sorted(set(res.get("names") or []), key=lambda s: s.lower())
            with self._state_lock:
                self._mark_connected(str(res.get("version", "") or ""))
                self._fonts = names
                self.font_manager.update_illustrator_fonts(set(names))
            return {"ok": True, "fonts": list(names), "state": self.get_state()}

    def render_preview(self, row_index: Any) -> Dict[str, Any]:
        try:
            row = int(row_index)
        except (TypeError, ValueError) as exc:
            raise DesignError("Chỉ số sinh viên không hợp lệ.", 400, "BAD_ROW") from exc
        with self._op_lock:
            with self._state_lock:
                if self._is_job_active_locked() and self.job.get("status") != "paused":
                    raise DesignError(
                        "Đang xử lý hàng loạt. Vui lòng tạm dừng để xem trước.",
                        409,
                        "JOB_ACTIVE",
                    )
                self._render_preview_locked(row)
            return self.get_state()

    # ------------------------------------------------------------------
    # Batch job
    # ------------------------------------------------------------------
    def _validate_batch_locked(self, payload: Dict[str, Any]) -> Tuple[str, List[int], Optional[ExportConfig], float, int]:
        mode = str(payload.get("mode") or "").strip().lower()
        if mode not in ("upload", "export"):
            raise DesignError("Chế độ xử lý hàng loạt không hợp lệ.", 400, "BAD_MODE")
        if not self.document:
            raise DesignError("Vui lòng nhập file Illustrator (.ai) trước.", 400, "NO_DOCUMENT")
        if not self.students:
            raise DesignError("Vui lòng nhập file Excel có dữ liệu sinh viên.", 400, "NO_STUDENTS")
        if not self.mapping_cfg.any_linked():
            raise DesignError(
                "Vui lòng liên kết ít nhất 1 trường (Họ và tên, MSSV hoặc Lớp) với cột Excel và vùng chữ "
                "trên ảnh xem trước.",
                400,
                "NO_MAPPING",
            )

        frames = self._doc_frames_locked()
        if frames:
            stale: List[str] = []
            dup: List[str] = []
            used: Dict[str, str] = {}
            for key in FIELD_ORDER:
                fm = self.mapping_cfg.fields[key]
                if not (fm.linked and fm.text_frame):
                    continue
                resolved = resolve_text_frame_ref(fm.text_frame, frames)
                if resolved is None:
                    stale.append(FIELD_LABELS[key])
                    continue
                ident = frame_identity(resolved)
                if ident in used:
                    dup.append(f"{FIELD_LABELS[used[ident]]} & {FIELD_LABELS[key]}")
                else:
                    used[ident] = key
            if stale:
                raise DesignError(
                    "Vùng chữ của các trường sau không còn trong tài liệu Illustrator hiện tại: "
                    + ", ".join(stale)
                    + ". Vui lòng liên kết lại trước khi tiếp tục.",
                    400,
                    "STALE_MAPPING",
                )
            if dup:
                raise DesignError(
                    "Một vùng chữ đang được liên kết cho nhiều trường: "
                    + "; ".join(dup)
                    + ". Mỗi vùng chữ chỉ nên gắn với một trường để tránh ghi đè dữ liệu.",
                    400,
                    "DUP_MAPPING",
                )

        indices = BatchProcessor.build_target_indices(self.students)
        if not indices:
            raise DesignError(
                "Không có sinh viên hợp lệ để xử lý. Vui lòng kiểm tra dữ liệu Họ tên / MSSV.",
                400,
                "NO_VALID_ROWS",
            )

        # Tuỳ chọn chung
        try:
            batch_size = max(1, min(10, int(payload.get("batch_size", 10))))
        except (TypeError, ValueError):
            batch_size = 10
        try:
            min_font_size = _clamp(float(payload.get("min_font_size", 10.0)), 4.0, 200.0)
        except (TypeError, ValueError):
            min_font_size = 10.0
        self.auto_shrink_name = bool(payload.get("auto_shrink_name", True))
        self.min_font_size = min_font_size
        self.batch_size = batch_size

        export_cfg: Optional[ExportConfig] = None
        if mode == "export":
            raw_name = str(payload.get("rar_filename") or "").strip() or "ChungNhan.rar"
            rar_name = format_rar_filename(raw_name[:200])
            try:
                ppi = int(round(float(payload.get("ppi", 300))))
            except (TypeError, ValueError) as exc:
                raise DesignError("Độ phân giải PPI không hợp lệ.", 400, "BAD_PPI") from exc
            if not (36 <= ppi <= 1200):
                raise DesignError("Độ phân giải PPI phải nằm trong khoảng 36 – 1200.", 400, "BAD_PPI")
            os.makedirs(self.output_dir, exist_ok=True)
            export_cfg = ExportConfig(
                output_dir=self.output_dir,
                filename_pattern=rar_name,
                ppi=ppi,
                allow_overwrite=True,
            )
        return mode, indices, export_cfg, min_font_size, batch_size

    def start_batch(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        with self._op_lock:
            with self._state_lock:
                if self._is_job_active_locked():
                    raise DesignError(
                        "Một tác vụ hàng loạt đang chạy hoặc tạm dừng. Vui lòng Tiếp tục hoặc Dừng trước khi chạy tác vụ mới.",
                        409,
                        "JOB_ACTIVE",
                    )
                mode, indices, export_cfg, min_font_size, batch_size = self._validate_batch_locked(payload)
                self._invalidate_preview_locked()
                self._cancel_batch = False
                self._pause_event.set()
                self._paused_batch = None
                self.notice = ""
                job = self._new_idle_job()
                job.update(
                    {
                        "status": "running",
                        "mode": mode,
                        "total": len(indices),
                        "started_at": time.time(),
                        "message": "Đang xuất PNG..." if mode == "export" else "Đang chuẩn bị kiểm tra dữ liệu...",
                    }
                )
                self.job = job
                args = {
                    "ctype": "run_export_batch" if mode == "export" else "run_upload_batch",
                    "mode": mode,
                    "students": list(self.students),
                    "indices": list(indices),
                    "mappings": self.mapping_cfg.to_jsx_mappings(),
                    "batch_size": batch_size,
                    "export_cfg": export_cfg,
                    "auto_shrink": bool(self.auto_shrink_name),
                    "min_font_size": float(min_font_size),
                }
                self._cmd_queue.put({"type": "run_batch", "args": args, "future": None})
            return self.get_state()

    def pause_batch(self) -> Dict[str, Any]:
        with self._state_lock:
            if self.job.get("status") != "running":
                raise DesignError("Không có tác vụ nào đang chạy để tạm dừng.", 409, "NOT_RUNNING")
            if not self.job.get("stopping"):
                self._pause_event.clear()
                self.job["message"] = "Đang chờ hoàn tất thao tác Illustrator hiện tại để tạm dừng..."
            return self.get_state()

    def resume_batch(self) -> Dict[str, Any]:
        with self._state_lock:
            if self.job.get("status") != "paused":
                raise DesignError("Tác vụ hiện không ở trạng thái tạm dừng.", 409, "NOT_PAUSED")
            state = self._paused_batch
            self._pause_event.set()
            self.job["status"] = "running"
            self.job["message"] = "Đang tiếp tục xử lý..."
            self.notice = ""
            if state is not None:
                self._cmd_queue.put({"type": "resume_batch", "args": {}, "future": None})
            return self.get_state()

    def stop_batch(self) -> Dict[str, Any]:
        with self._state_lock:
            if self.job.get("status") not in ("running", "paused"):
                raise DesignError("Không có tác vụ nào đang chạy để dừng.", 409, "NOT_RUNNING")
            self._cancel_batch = True
            self._pause_event.set()
            self.job["stopping"] = True
            self.job["message"] = "Đang dừng an toàn và lưu tiến độ..."
            if self.job.get("status") == "paused":
                state = self._paused_batch
                self.job["status"] = "running"
                if state is not None:
                    self._cmd_queue.put({"type": "resume_batch", "args": {}, "future": None})
            return self.get_state()

    # ------------------------------------------------------------------
    # Worker: batch execution (chuyển thể từ core/worker.py)
    # ------------------------------------------------------------------
    def _update_job(self, **fields: Any) -> None:
        with self._state_lock:
            self.job.update(fields)

    def _cleanup_batch_dirs(self, staging_dir: str, scratch_root: str) -> None:
        for path in (staging_dir, scratch_root):
            try:
                if path and os.path.isdir(path):
                    shutil.rmtree(path, ignore_errors=True)
            except Exception:
                pass

    def _handle_batch_crash(self, exc: BaseException) -> None:
        logger.exception("Batch job crashed: %s", exc)
        message = str(exc) or "Lỗi không xác định"
        with self._state_lock:
            self._paused_batch = None
            self.job.update(
                {
                    "status": "error",
                    "error": message,
                    "message": "Tác vụ hàng loạt gặp lỗi: " + message,
                    "packing_rar": False,
                    "stopping": False,
                    "finished_at": time.time(),
                }
            )
            self._cancel_batch = False

    def _record_job_result(
        self,
        students: List[StudentRecord],
        r_idx: int,
        ok: bool,
        status_txt: str,
        out_path: str,
        err_msg: str,
        completed: int,
        total: int,
        success_count: int,
        error_count: int,
        cursor_pos: Optional[int] = None,
    ) -> None:
        st = students[r_idx] if 0 <= r_idx < len(students) else None
        label = f"{st.name} ({st.mssv})" if st is not None else f"Dòng {r_idx + 1}"
        output_name = os.path.basename(out_path) if out_path else ""
        entry = {
            "status": status_txt,
            "ok": bool(ok),
            "output": output_name if ok else "",
            "error": (err_msg or "") if not ok else "",
        }
        log_entry = {
            "row": r_idx,
            "label": label,
            "ok": bool(ok),
            "status": status_txt,
            "detail": output_name if ok else (err_msg or "Lỗi không xác định"),
            "t": time.time(),
        }
        with self._state_lock:
            job = self.job
            job["results"][str(r_idx)] = entry
            logs = job["logs"]
            logs.append(log_entry)
            if len(logs) > 2000:
                del logs[: len(logs) - 2000]
            job["completed"] = completed
            job["total"] = total
            job["success_count"] = success_count
            job["error_count"] = error_count
            job["cursor"] = cursor_pos if cursor_pos is not None else completed

    def _worker_execute_batch(self, args: Dict[str, Any]) -> None:
        """Chạy Upload/Export hàng loạt nguyên trạng logic bản desktop."""
        resume_state = args.get("_resume_state") if args else None
        if resume_state is not None:
            state = resume_state
            ctype = state["ctype"]
            args = state.get("args") or {}
            students: List[StudentRecord] = state["students"]
            indices: List[int] = state["indices"]
            mappings: Dict[str, Any] = state["mappings"]
            batch_size: int = state["batch_size"]
            export_cfg: Optional[ExportConfig] = state["export_cfg"]
            auto_shrink: bool = state["auto_shrink"]
            min_font_size: float = state["min_font_size"]
            pos: int = state["pos"]
            completed: int = state["completed"]
            success_count: int = state["success_count"]
            error_count: int = state["error_count"]
            total: int = state["total"]
            staging_dir: str = state["staging_dir"]
            scratch_root: str = state.get("scratch_root", "")
            rar_export_cfg: Optional[ExportConfig] = state["rar_export_cfg"]
            output_paths: Dict[int, str] = state.get("output_paths", {})
            mode = "export" if ctype == "run_export_batch" else "upload"
            do_export = mode == "export"
            self._is_batch_active = True
            self._update_job(
                status="running",
                stopping=False,
                packing_rar=False,
                message="Đang xuất PNG..." if do_export else "Đang chuẩn bị kiểm tra dữ liệu...",
            )
            if do_export and export_cfg and not scratch_root:
                scratch_root = tempfile.mkdtemp(
                    prefix=f"exp_resume_{int(time.time() * 1000)}_", dir=self.ascii_root
                )
        else:
            mode = "export" if args.get("ctype") == "run_export_batch" else "upload"
            ctype = args.get("ctype") or ("run_export_batch" if mode == "export" else "run_upload_batch")
            do_export = mode == "export"
            students = args["students"]
            indices = list(args["indices"])
            mappings = args["mappings"]
            batch_size = max(1, min(10, int(args.get("batch_size", 10))))
            export_cfg = args.get("export_cfg")
            auto_shrink = bool(args.get("auto_shrink_name", args.get("auto_shrink", True)))
            min_font_size = float(args.get("min_font_size", 10.0))

            pos = 0
            completed = 0
            success_count = 0
            error_count = 0
            total = len(indices)

            staging_dir = ""
            scratch_root = ""
            rar_export_cfg = export_cfg
            output_paths: Dict[int, str] = {}
            if do_export and export_cfg:
                stamp = f"{time.strftime('%Y%m%d_%H%M%S')}_{os.getpid()}_{int(time.time() * 1000) % 1000}"
                staging_dir = os.path.abspath(os.path.join(self.staging_root, f"rar_staging_{stamp}"))
                os.makedirs(staging_dir, exist_ok=True)
                rar_export_cfg = ExportConfig(
                    output_dir=staging_dir,
                    filename_pattern=export_cfg.filename_pattern,
                    ppi=export_cfg.ppi,
                    allow_overwrite=True,
                )
                output_paths = build_unique_png_paths(students, indices, staging_dir)
                scratch_root = tempfile.mkdtemp(prefix=f"exp_{stamp}_", dir=self.ascii_root)

            self._cancel_batch = False
            self._pause_event.set()
            self._is_batch_active = True

        bridge = self.bridge
        if bridge is None:
            raise IllustratorError("Worker Illustrator chưa sẵn sàng.", "NO_BRIDGE")

        def _pack_rar_if_needed() -> str:
            if not do_export or not export_cfg or not staging_dir or success_count == 0:
                return ""
            self._update_job(
                packing_rar=True,
                message=f"Đang nén {success_count} ảnh thành file .rar...",
            )
            rar_name = format_rar_filename(export_cfg.filename_pattern)
            rar_path = os.path.abspath(os.path.join(export_cfg.output_dir, rar_name))
            ok_rar, msg_rar = create_rar_from_folder(rar_path, staging_dir)
            if not ok_rar:
                with self._state_lock:
                    self.job["rar_error"] = msg_rar or "Lỗi nén RAR."
                    self.job["packing_rar"] = False
                return ""
            try:
                size = os.path.getsize(rar_path)
                mtime = os.path.getmtime(rar_path)
            except OSError:
                size, mtime = 0, time.time()
            with self._state_lock:
                self.rar_info = {
                    "filename": os.path.basename(rar_path),
                    "path": rar_path,
                    "size": size,
                    "mtime": mtime,
                }
                self.job["packing_rar"] = False
            return rar_path

        def _cleanup_scratch_dir(path: str) -> None:
            if path and os.path.isdir(path):
                shutil.rmtree(path, ignore_errors=True)

        keep_paused = False
        try:
            while pos < total:
                # Điểm dừng an toàn: giữa các bản ghi / nhóm, không dừng giữa lệnh Illustrator.
                if not self._pause_event.is_set():
                    self._paused_batch = {
                        "ctype": ctype,
                        "args": args,
                        "students": students,
                        "indices": indices,
                        "mappings": mappings,
                        "batch_size": batch_size,
                        "export_cfg": export_cfg,
                        "auto_shrink": auto_shrink,
                        "min_font_size": min_font_size,
                        "pos": pos,
                        "completed": completed,
                        "success_count": success_count,
                        "error_count": error_count,
                        "total": total,
                        "staging_dir": staging_dir,
                        "scratch_root": scratch_root,
                        "rar_export_cfg": rar_export_cfg,
                        "output_paths": output_paths,
                    }
                    keep_paused = True
                    self._update_job(
                        status="paused",
                        cursor=pos,
                        stopping=False,
                        message=(
                            f"Đã tạm dừng tại bản ghi {pos}/{total}. "
                            "Có thể chọn sinh viên để xem trước hoặc chỉnh sửa chữ."
                        ),
                    )
                    return

                if self._cancel_batch or self._stop_thread:
                    final_rar = _pack_rar_if_needed()
                    rar_err = ""
                    with self._state_lock:
                        rar_err = str(self.job.get("rar_error", "") or "")
                    if do_export:
                        if final_rar:
                            msg = (
                                f"Đã dừng tại bản ghi {pos}/{total}. Đã lưu {success_count} ảnh vào file RAR "
                                f"{os.path.basename(final_rar)}."
                            )
                        elif success_count > 0:
                            msg = (
                                f"Đã dừng tại bản ghi {pos}/{total}. Không tạo được file RAR"
                                + (f": {rar_err}" if rar_err else ".")
                                + " File RAR cũ (nếu có) được giữ nguyên."
                            )
                        else:
                            msg = (
                                f"Đã dừng tại bản ghi {pos}/{total}. "
                                "Chưa có ảnh nào xuất thành công nên file RAR cũ (nếu có) được giữ nguyên."
                            )
                    else:
                        msg = f"Đã dừng tại bản ghi {pos}/{total}. Kết quả trước đó đã được giữ lại."
                    self._update_job(
                        status="stopped",
                        cursor=pos,
                        finished_at=time.time(),
                        packing_rar=False,
                        stopping=False,
                        error="",
                        message=msg,
                    )
                    return

                # Xuất PNG chạy từng ảnh một (giống bản desktop): progress mượt, dừng/tạm dừng tức thì.
                chunk_size = 1 if do_export else batch_size
                chunk_indices = indices[pos : pos + chunk_size]

                export_dirs: Dict[int, str] = {}
                if do_export and scratch_root:
                    for r_idx in chunk_indices:
                        rdir = os.path.join(scratch_root, f"r{r_idx}")
                        shutil.rmtree(rdir, ignore_errors=True)
                        os.makedirs(rdir, exist_ok=True)
                        export_dirs[r_idx] = rdir

                try:
                    payload_records = BatchProcessor.prepare_batch_payload(
                        students,
                        chunk_indices,
                        rar_export_cfg,
                        auto_shrink,
                        min_font_size,
                        do_export,
                        output_paths=output_paths,
                        export_dirs=export_dirs,
                    )
                    if payload_records:
                        res = bridge.process_batch(mappings, payload_records, do_export=do_export)
                        handled = set()
                        for item in res.get("results", []):
                            r_idx = int(item["rowIndex"])
                            if r_idx in handled:
                                continue
                            handled.add(r_idx)
                            ok_item = bool(item.get("ok"))
                            err_msg = str(item.get("error", "") or "")
                            final_path = output_paths.get(r_idx, "") or str(item.get("outputPath", "") or "")

                            if ok_item and do_export:
                                scratch_dir = export_dirs.get(r_idx, "")
                                produced = find_exported_png(scratch_dir) if scratch_dir else ""
                                if not produced and final_path and os.path.isfile(final_path):
                                    produced = final_path
                                if not produced:
                                    ok_item = False
                                    err_msg = "Illustrator không tạo được file PNG (file rỗng hoặc không tồn tại)."
                                else:
                                    try:
                                        if not final_path:
                                            raise OSError("Thiếu đường dẫn PNG đích.")
                                        if os.path.normcase(os.path.abspath(produced)) != os.path.normcase(
                                            os.path.abspath(final_path)
                                        ):
                                            move_file_replace(produced, final_path)
                                        if not (os.path.isfile(final_path) and os.path.getsize(final_path) > 0):
                                            raise OSError("File PNG đích rỗng hoặc không tồn tại.")
                                    except OSError as exc:
                                        ok_item = False
                                        err_msg = f"Không lưu được ảnh PNG: {exc}"

                            if ok_item:
                                success_count += 1
                                status_txt = "Đã xuất PNG" if do_export else "Sẵn sàng"
                                out_path = final_path if do_export else str(item.get("outputPath", "") or "")
                            else:
                                error_count += 1
                                status_txt = "Lỗi"
                                out_path = ""
                                if not err_msg:
                                    err_msg = "Lỗi không xác định"
                            completed += 1
                            self._record_job_result(
                                students, r_idx, ok_item, status_txt, out_path, err_msg,
                                completed, total, success_count, error_count,
                            )

                        for r_idx in chunk_indices:
                            if r_idx not in handled:
                                error_count += 1
                                completed += 1
                                self._record_job_result(
                                    students, r_idx, False, "Lỗi", "",
                                    "Illustrator không trả về kết quả cho bản ghi này.",
                                    completed, total, success_count, error_count,
                                )
                finally:
                    for r_idx in chunk_indices:
                        _cleanup_scratch_dir(export_dirs.get(r_idx, ""))

                pos += len(chunk_indices)
                with self._state_lock:
                    self.job["cursor"] = pos

            final_rar = _pack_rar_if_needed()
            rar_err = ""
            with self._state_lock:
                rar_err = str(self.job.get("rar_error", "") or "")
            if do_export:
                if final_rar:
                    msg = (
                        f"Hoàn tất xuất RAR! Thành công: {success_count}, Lỗi/Bỏ qua: {error_count}. "
                        f"File RAR: {os.path.basename(final_rar)}"
                    )
                elif success_count > 0:
                    msg = (
                        f"Thành công: {success_count}, Lỗi/Bỏ qua: {error_count}. "
                        "Không tạo được file RAR"
                        + (f" ({rar_err})" if rar_err else ".")
                        + " File RAR cũ (nếu có) được giữ nguyên."
                    )
                else:
                    msg = (
                        f"Không có ảnh nào xuất thành công (Lỗi/Bỏ qua: {error_count}). "
                        "File RAR cũ (nếu có) được giữ nguyên."
                    )
            else:
                msg = f"Upload hoàn tất! Thành công: {success_count}, Lỗi/Bỏ qua: {error_count}."
            self._update_job(
                status="done",
                finished_at=time.time(),
                packing_rar=False,
                stopping=False,
                error="",
                cursor=total,
                message=msg,
            )
        finally:
            self._is_batch_active = False
            if not keep_paused:
                self._paused_batch = None
                self._cleanup_batch_dirs(staging_dir, scratch_root)
