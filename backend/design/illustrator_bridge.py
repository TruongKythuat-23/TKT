import json
import os
import shutil
import time
from typing import Any, Dict, Optional, Set

try:  # pywin32 chỉ có trên Windows; thiếu thì báo lỗi rõ ràng khi kết nối.
    import pythoncom
    import win32com.client
except Exception:  # pragma: no cover
    pythoncom = None
    win32com = None

try:
    import win32con
    import win32gui
except Exception:  # pragma: no cover
    win32con = None
    win32gui = None


class IllustratorError(Exception):
    def __init__(self, message: str, error_code: str = "AI_ERROR"):
        super().__init__(message)
        self.error_code = error_code


class IllustratorBridge:
    """COM + ExtendScript JSX bridge. Must ONLY be used from the dedicated COM worker thread."""

    def __init__(self, scripts_dir: str, temp_dir: str):
        self.scripts_dir = scripts_dir
        self.temp_dir = temp_dir
        self.app = None
        self.working_ai_path: str = ""
        self.source_ai_path: str = ""

    def connect(self) -> str:
        """Connect to running Adobe Illustrator or launch it automatically in background."""
        if win32com is None:
            raise IllustratorError(
                "Thiếu thư viện pywin32 để điều khiển Adobe Illustrator. "
                "Vui lòng chạy: pip install pywin32",
                "MISSING_PYWIN32",
            )
        try:
            try:
                self.app = win32com.client.GetActiveObject("Illustrator.Application")
            except Exception:
                self.app = win32com.client.Dispatch("Illustrator.Application")

            # Wait briefly if Illustrator is still initializing
            for _ in range(15):
                try:
                    _ = self.app.Documents.Count
                    break
                except Exception:
                    time.sleep(0.5)

            # Suppress modal alerts (missing fonts, color profile warnings) during automation
            try:
                self.app.UserInteractionLevel = -1  # aiDontDisplayAlerts
            except Exception:
                pass

            self._minimize_illustrator_window()
            version = str(getattr(self.app, "Version", "Adobe Illustrator"))
            return version
        except Exception as exc:
            raise IllustratorError(
                f"Không thể kết nối Adobe Illustrator. Vui lòng kiểm tra Illustrator đã được cài đặt chưa.\nChi tiết: {exc}",
                "CONNECT_FAILED",
            )

    def ensure_connected(self) -> None:
        if self.app is None:
            self.connect()
        try:
            _ = self.app.Documents.Count
        except Exception:
            self.connect()

    def open_working_copy(self, source_ai_path: str) -> Dict[str, Any]:
        """Copy original .ai to temp/working_copy.ai and open it so original is never overwritten."""
        self.ensure_connected()
        if not os.path.isfile(source_ai_path):
            raise IllustratorError(f"Không tìm thấy file Illustrator: {source_ai_path}", "FILE_NOT_FOUND")

        os.makedirs(self.temp_dir, exist_ok=True)
        base_name = os.path.splitext(os.path.basename(source_ai_path))[0]
        stamp = int(time.time())
        working_path = os.path.abspath(os.path.join(self.temp_dir, f"{base_name}_working_{stamp}.ai"))
        shutil.copy2(source_ai_path, working_path)

        # Close & remove our previous working copy so Illustrator does not accumulate documents/temp files.
        previous_working = self.working_ai_path
        if previous_working and os.path.normcase(previous_working) != os.path.normcase(working_path):
            self._close_document_by_path(previous_working)
            try:
                if os.path.isfile(previous_working):
                    os.remove(previous_working)
            except OSError:
                pass

        self.source_ai_path = source_ai_path
        self.working_ai_path = working_path

        last_exc = None
        for _ in range(10):
            try:
                self.app.Open(working_path)
                last_exc = None
                break
            except Exception as exc:
                last_exc = exc
                time.sleep(0.6)
        if last_exc is not None:
            raise IllustratorError(f"Không thể mở file Illustrator: {last_exc}", "OPEN_FAILED")

        self._minimize_illustrator_window()
        return self.read_document()

    def close_working_copy(self) -> None:
        """Close the working document in Illustrator (if still open) and delete its temp copy."""
        path = self.working_ai_path
        if path:
            if self.app is not None:
                try:
                    self._close_document_by_path(path)
                except Exception:
                    pass
            try:
                if os.path.isfile(path):
                    os.remove(path)
            except OSError:
                pass
        self.working_ai_path = ""

    def _close_document_by_path(self, full_path: str) -> None:
        """Close an Illustrator document previously opened by this bridge (best-effort)."""
        try:
            target = os.path.normcase(os.path.abspath(full_path))
            count = self.app.Documents.Count
            for i in range(1, count + 1):
                try:
                    d = self.app.Documents.Item(i)
                    if os.path.normcase(os.path.abspath(str(d.FullName))) == target:
                        # Illustrator COM SaveOptions: 2 = aiDoNotSaveChanges
                        # (the ExtendScript numeric 1852776480 is rejected by COM
                        # with "Enumerated value expected", so old working copies
                        # silently stayed open before).
                        d.Close(2)
                        return
                except Exception:
                    continue
        except Exception:
            pass

    @staticmethod
    def _minimize_illustrator_window() -> None:
        """Keep Adobe Illustrator minimized so the user stays in Certificate Batch Generator."""
        if win32gui is None or win32con is None:
            return
        try:
            def _cb(hwnd, _):
                if win32gui.IsWindowVisible(hwnd):
                    title = win32gui.GetWindowText(hwnd) or ""
                    if "Adobe Illustrator" in title:
                        win32gui.ShowWindow(hwnd, win32con.SW_MINIMIZE)
            win32gui.EnumWindows(_cb, None)
        except Exception:
            pass

    def _load_jsx_with_includes(self, script_name: str) -> str:
        jsx_path = os.path.abspath(os.path.join(self.scripts_dir, script_name))
        if not os.path.isfile(jsx_path):
            raise IllustratorError(f"Không tìm thấy script JSX: {jsx_path}", "SCRIPT_MISSING")

        with open(jsx_path, "r", encoding="utf-8") as f:
            code = f.read()

        # Inline #include "..." directives so DoJavaScript works reliably even with Unicode paths
        inc_prefix = '#include "common.jsxinc"'
        if inc_prefix in code:
            inc_path = os.path.abspath(os.path.join(self.scripts_dir, "common.jsxinc"))
            if os.path.isfile(inc_path):
                with open(inc_path, "r", encoding="utf-8") as inc_f:
                    code = code.replace(inc_prefix, inc_f.read(), 1)
        return code

    def run_jsx(self, script_name: str, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        self.ensure_connected()
        code = self._load_jsx_with_includes(script_name)

        try:
            if payload is not None:
                # ASCII-escaped JSON (\uXXXX) avoids any legacy encoding issue when
                # passing Vietnamese text through the COM DoJavaScript bridge; JS eval
                # decodes the escapes back to the exact Unicode string.
                args = [json.dumps(payload, ensure_ascii=True)]
                raw_result = self.app.DoJavaScript(code, args)
            else:
                raw_result = self.app.DoJavaScript(code)
        except Exception as exc:
            err_str = str(exc)
            if "-2147023170" in err_str or "-2147023174" in err_str or "RPC" in err_str:
                # Illustrator process crashed or disconnected; clear dead COM proxy
                # so the next operation can reconnect cleanly.
                self.app = None
            raise IllustratorError(f"Lỗi thực thi ExtendScript ({script_name}): {exc}", "JSX_EXEC_ERROR")

        if not raw_result:
            return {"ok": False, "errorCode": "EMPTY_RESPONSE", "message": "Illustrator không trả về dữ liệu."}

        try:
            data = json.loads(raw_result)
        except Exception:
            raise IllustratorError(f"Phản hồi từ Illustrator không hợp lệ: {raw_result[:200]}", "INVALID_JSON")

        if not data.get("ok", False):
            raise IllustratorError(
                data.get("message", "Lỗi không xác định từ Illustrator."),
                data.get("errorCode", "JSX_ERROR"),
            )
        return data

    def read_document(self) -> Dict[str, Any]:
        return self.run_jsx("read_document.jsx")

    def read_selection(self) -> Dict[str, Any]:
        return self.run_jsx("read_selection.jsx")

    def update_text(self, ref: Dict[str, Any], props: Dict[str, Any]) -> Dict[str, Any]:
        return self.run_jsx("update_text.jsx", {"ref": ref, "props": props})

    def process_batch(
        self,
        mappings: Dict[str, Any],
        records: list,
        do_export: bool = False,
    ) -> Dict[str, Any]:
        return self.run_jsx(
            "process_batch.jsx",
            {
                "mappings": mappings,
                "records": records,
                "doExport": do_export,
            },
        )

    def export_preview(self, output_path: str, ppi: int = 150, export_dir: str = "") -> str:
        payload: Dict[str, Any] = {"outputPath": output_path, "ppi": ppi}
        if export_dir:
            payload["exportDir"] = export_dir
        res = self.run_jsx("export_preview.jsx", payload)
        return res.get("outputPath", output_path)

    def export_png(self, output_path: str, ppi: int = 300) -> str:
        res = self.run_jsx("export_png.jsx", {"outputPath": output_path, "ppi": ppi})
        return res.get("outputPath", output_path)

    def get_installed_font_names(self) -> Set[str]:
        # Lấy danh sách font bằng một lần gọi ExtendScript (nhanh hơn nhiều so với
        # duyệt hàng nghìn TextFonts qua COM từ Python).
        data = self.run_jsx("list_fonts.jsx")
        names: Set[str] = set()
        for item in data.get("names") or []:
            name = str(item or "").strip()
            if name:
                names.add(name)
        return names
