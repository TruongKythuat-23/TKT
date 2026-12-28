import ctypes
from ctypes import wintypes
import os
import shutil
import winreg
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Set, Tuple

try:  # fontTools là tuỳ chọn: chỉ dùng để đọc metadata font.
    from fontTools.ttLib import TTFont
except Exception:  # pragma: no cover - môi trường không có fontTools
    TTFont = None

VIETNAMESE_TEST_CHARS = (
    "ăâđêôơưĂÂĐÊÔƠƯ"
    "áàảãạắằẳẵặấầẩẫậ"
    "éèẻẽẹếềểễệ"
    "íìỉĩịóòỏõọốồổỗộớờởỡợ"
    "úùủũụứừửữựýỳỷỹỵ"
)


@dataclass
class FontInfo:
    file_path: str
    family: str
    style: str
    postscript_name: str
    supports_vietnamese: bool = True
    missing_vn_chars: List[str] = field(default_factory=list)
    recognized_by_ai: Optional[bool] = None


def _get_name_record(tt: TTFont, name_id: int) -> str:
    name_table = tt.get("name")
    if not name_table:
        return ""
    # Prefer Windows Unicode BMP (platformID=3, platEncID=1)
    for rec in name_table.names:
        if rec.nameID == name_id and rec.platformID == 3 and rec.platEncID in (1, 10):
            try:
                return rec.toUnicode().strip()
            except Exception:
                pass
    for rec in name_table.names:
        if rec.nameID == name_id:
            try:
                return rec.toUnicode().strip()
            except Exception:
                pass
    return ""


class FontManager:
    def __init__(self, fonts_dir: str = ""):
        self.fonts_dir = fonts_dir
        self.fonts: List[FontInfo] = []
        self.ai_font_names: Set[str] = set()
        self._by_ps_name: Dict[str, FontInfo] = {}

    def scan_directory(self, directory: Optional[str] = None) -> List[FontInfo]:
        target_dir = directory or self.fonts_dir
        self.fonts_dir = target_dir
        scanned: List[FontInfo] = []

        if not target_dir or not os.path.isdir(target_dir):
            self.fonts = []
            self._by_ps_name = {}
            return scanned

        for root, _dirs, files in os.walk(target_dir):
            for fname in files:
                if fname.startswith("._"):
                    continue
                ext = os.path.splitext(fname)[1].lower()
                if ext not in (".ttf", ".otf"):
                    continue
                fpath = os.path.join(root, fname)
                info = self._read_font_metadata(fpath)
                if info:
                    if self.ai_font_names:
                        info.recognized_by_ai = info.postscript_name in self.ai_font_names
                    scanned.append(info)

        scanned.sort(key=lambda f: (f.family.lower(), f.style.lower()))
        self.fonts = scanned
        self._rebuild_index()
        return scanned

    def _rebuild_index(self) -> None:
        self._by_ps_name = {}
        for f in self.fonts:
            self._by_ps_name.setdefault(f.postscript_name, f)

    def _read_font_metadata(self, file_path: str) -> Optional[FontInfo]:
        if TTFont is None:
            return None
        try:
            tt = TTFont(file_path, lazy=True)
            try:
                family = _get_name_record(tt, 16) or _get_name_record(tt, 1) or os.path.splitext(os.path.basename(file_path))[0]
                style = _get_name_record(tt, 17) or _get_name_record(tt, 2) or "Regular"
                ps_name = _get_name_record(tt, 6) or f"{family}-{style}".replace(" ", "")

                cmap = tt.getBestCmap() or {}
                missing = [ch for ch in VIETNAMESE_TEST_CHARS if ord(ch) not in cmap]
                supports_vn = len(missing) == 0

                return FontInfo(
                    file_path=file_path,
                    family=family,
                    style=style,
                    postscript_name=ps_name,
                    supports_vietnamese=supports_vn,
                    missing_vn_chars=missing[:10],
                )
            finally:
                tt.close()
        except Exception:
            return None

    def update_illustrator_fonts(self, ai_font_names: Set[str]) -> None:
        self.ai_font_names = set(ai_font_names)
        if not self.fonts and self.ai_font_names:
            self.fonts = [
                FontInfo(
                    file_path="",
                    family=name,
                    style="",
                    postscript_name=name,
                    supports_vietnamese=True,
                    recognized_by_ai=True,
                )
                for name in sorted(self.ai_font_names, key=lambda s: s.lower())
            ]
            self._rebuild_index()
        else:
            for f in self.fonts:
                f.recognized_by_ai = f.postscript_name in self.ai_font_names

    def check_font_vietnamese_support(self, postscript_name: str) -> Tuple[bool, str]:
        f = self._by_ps_name.get(postscript_name)
        if f is None:
            for candidate in self.fonts:
                if candidate.postscript_name == postscript_name:
                    f = candidate
                    break
        if f is not None:
            if not f.supports_vietnamese:
                sample = "".join(f.missing_vn_chars[:6])
                return False, f"Font '{f.family} {f.style}' thiếu ký tự tiếng Việt (ví dụ: {sample})."
            return True, ""
        return True, ""

    def search(self, query: str) -> List[FontInfo]:
        q = (query or "").strip().lower()
        if not q:
            return list(self.fonts)
        return [
            f for f in self.fonts
            if q in f.family.lower() or q in f.style.lower() or q in f.postscript_name.lower()
        ]

    @staticmethod
    def install_font_for_current_user(font_info: FontInfo) -> Tuple[bool, str]:
        """Install/activate a licensed font for the current Windows user without admin UAC."""
        src = font_info.file_path
        if not os.path.isfile(src):
            return False, f"Không tìm thấy file font: {src}"

        try:
            local_fonts_dir = os.path.join(
                os.environ.get("LOCALAPPDATA", os.path.expanduser("~")),
                "Microsoft",
                "Windows",
                "Fonts",
            )
            os.makedirs(local_fonts_dir, exist_ok=True)
            dst = os.path.join(local_fonts_dir, os.path.basename(src))
            if os.path.abspath(src).lower() != os.path.abspath(dst).lower():
                shutil.copy2(src, dst)

            # Register font in current session (explicit argtypes so 64-bit handles are safe)
            FR_PRIVATE = 0x10
            gdi32 = ctypes.windll.gdi32
            add_font = gdi32.AddFontResourceExW
            add_font.argtypes = [wintypes.LPCWSTR, wintypes.UINT, ctypes.c_void_p]
            add_font.restype = ctypes.c_int
            added = add_font(dst, 0, None)
            if added == 0:
                added = add_font(dst, FR_PRIVATE, None)
            if added == 0:
                return False, f"Windows không nạp được font: {dst}"

            # Notify running apps (Illustrator, Office...) that the font list changed.
            try:
                HWND_BROADCAST = 0xFFFF
                WM_FONTCHANGE = 0x001D
                SMTO_ABORTIFHUNG = 0x0002
                send_msg = ctypes.windll.user32.SendMessageTimeoutW
                send_msg.argtypes = [
                    wintypes.HWND, wintypes.UINT, ctypes.c_size_t, ctypes.c_ssize_t,
                    wintypes.UINT, wintypes.UINT, ctypes.POINTER(ctypes.c_size_t),
                ]
                send_msg.restype = ctypes.c_ssize_t
                result = ctypes.c_size_t(0)
                send_msg(HWND_BROADCAST, WM_FONTCHANGE, 0, 0, SMTO_ABORTIFHUNG, 1000, ctypes.byref(result))
            except Exception:
                pass

            # Persist in HKCU Fonts registry
            reg_path = r"Software\Microsoft\Windows NT\CurrentVersion\Fonts"
            ext = os.path.splitext(dst)[1].lower()
            suffix = " (OpenType)" if ext == ".otf" else " (TrueType)"
            reg_name = f"{font_info.family} {font_info.style}{suffix}"
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, reg_path, 0, winreg.KEY_SET_VALUE) as key:
                winreg.SetValueEx(key, reg_name, 0, winreg.REG_SZ, dst)

            return True, f"Đã cài đặt/kích hoạt font '{font_info.family} {font_info.style}'."
        except Exception as exc:
            return False, f"Không thể cài font '{font_info.family}': {exc}"
