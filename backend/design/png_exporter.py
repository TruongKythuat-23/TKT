import ctypes
import glob
import os
import re
import shutil
import subprocess
import time
import unicodedata
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple
from .excel_reader import StudentRecord

INVALID_WIN_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
MAX_FILENAME_BASE_LEN = 120
RESERVED_WIN_NAMES = {
    "CON", "PRN", "AUX", "NUL",
    *{f"COM{i}" for i in range(1, 10)},
    *{f"LPT{i}" for i in range(1, 10)},
}


@dataclass
class ExportConfig:
    output_dir: str = ""
    filename_pattern: str = "ChungNhan.rar"
    ppi: int = 300
    allow_overwrite: bool = True


def sanitize_filename(name: str) -> str:
    """Keep Vietnamese accents and spaces, strip invalid Windows filename chars."""
    text = unicodedata.normalize("NFC", name or "")
    text = text.replace("\r", " ").replace("\n", " ").replace("\t", " ")
    cleaned = INVALID_WIN_CHARS_RE.sub("", text).strip()
    cleaned = cleaned.rstrip(". ")
    if not cleaned:
        return "certificate"
    if cleaned.upper() in RESERVED_WIN_NAMES:
        cleaned += "_"
    return cleaned


def _truncate_base(base: str, max_len: int = MAX_FILENAME_BASE_LEN) -> str:
    if len(base) <= max_len:
        return base
    return base[:max_len].rstrip(". ") or "certificate"


def format_student_png_filename(student: StudentRecord) -> str:
    """Always name each PNG inside RAR as Họ và tên_MSSV.png."""
    def _part(value: str, drop_spaces: bool = False) -> str:
        s = unicodedata.normalize("NFC", value or "")
        s = re.sub(r"[\u200b-\u200d\ufeff]", "", s)
        s = re.sub(r"\s+", "" if drop_spaces else " ", s).strip()
        return s

    name = _part(student.name)
    mssv = _part(student.mssv, drop_spaces=True)
    parts = [p for p in (name, mssv) if p]
    base = "_".join(parts) if parts else f"ROW{student.excel_row}"
    base = _truncate_base(sanitize_filename(base))
    return base + ".png"


def build_unique_png_paths(
    students: List[StudentRecord],
    indices: List[int],
    output_dir: str,
) -> Dict[int, str]:
    """Build PNG output paths; duplicate Họ tên_MSSV gets a numeric suffix to avoid data loss."""
    used: set = set()
    paths: Dict[int, str] = {}
    for idx in indices:
        if idx < 0 or idx >= len(students):
            continue
        st = students[idx]
        fname = format_student_png_filename(st)
        stem, ext = os.path.splitext(fname)
        candidate = fname
        n = 2
        while candidate.lower() in used:
            candidate = f"{_truncate_base(stem)}_{n}{ext}"
            n += 1
        used.add(candidate.lower())
        paths[idx] = os.path.abspath(os.path.join(output_dir, candidate))
    return paths


def format_rar_filename(name: str) -> str:
    raw = (name or "ChungNhan.rar").strip()
    while raw.lower().endswith(".rar"):
        raw = raw[:-4].rstrip(" .")
    if not raw:
        raw = "ChungNhan"
    base = _truncate_base(sanitize_filename(raw))
    return base + ".rar"


def format_output_filename(pattern: str, student: StudentRecord) -> str:
    return format_student_png_filename(student)


def make_unique_path(path: str) -> str:
    """Return path unchanged if free, otherwise append ' (1)', ' (2)'... before extension."""
    if not os.path.exists(path):
        return path
    root, ext = os.path.splitext(path)
    idx = 1
    while True:
        candidate = f"{root} ({idx}){ext}"
        if not os.path.exists(candidate):
            return candidate
        idx += 1


def safe_remove_file(path: str) -> None:
    if not path:
        return
    try:
        if os.path.isfile(path):
            os.remove(path)
    except OSError:
        pass


def is_ascii_path(path: str) -> bool:
    try:
        return str(path).isascii()
    except Exception:
        return False


def _win_short_path(path: str) -> str:
    if os.name != "nt":
        return ""
    try:
        buf = ctypes.create_unicode_buffer(1024)
        n = ctypes.windll.kernel32.GetShortPathNameW(os.path.abspath(path), buf, len(buf))
        if 0 < n < len(buf):
            return buf.value
    except Exception:
        pass
    return ""


def get_ascii_temp_root(preferred_dir: str = "") -> str:
    """Return a writable directory whose full path contains only ASCII characters.

    Adobe Illustrator's ExtendScript ``File``/``Folder`` mangles non-ASCII path
    characters on Windows (e.g. ``Nguyễn`` becomes ``Nguy-n`` or ``Nguy?n``),
    so Illustrator silently writes to a different path/fails verification.
    Every path sent to JSX for reading/writing must therefore be ASCII-only;
    Python then renames the produced PNG to the real Unicode ``Họ và tên_MSSV.png``.
    """
    candidates: List[str] = []
    if preferred_dir:
        candidates.append(os.path.realpath(preferred_dir))
        candidates.append(os.path.abspath(preferred_dir))
        short = _win_short_path(preferred_dir)
        if short:
            candidates.append(short)
    public_dir = os.environ.get("PUBLIC") or r"C:\Users\Public"
    program_data = os.environ.get("PROGRAMDATA") or r"C:\ProgramData"
    candidates.append(os.path.join(public_dir, "CertificateBatchGenerator", "temp"))
    candidates.append(os.path.join(program_data, "CertificateBatchGenerator", "temp"))
    drive = os.path.splitdrive(os.path.abspath(preferred_dir or os.getcwd()))[0]
    if drive:
        candidates.append(os.path.join(drive + os.sep, "CBTemp"))

    seen = set()
    for cand in candidates:
        if not cand or not is_ascii_path(cand):
            continue
        key = os.path.normcase(os.path.abspath(cand))
        if key in seen:
            continue
        seen.add(key)
        try:
            os.makedirs(cand, exist_ok=True)
            probe = os.path.join(cand, f".write_test_{os.getpid()}_{int(time.time() * 1000)}")
            with open(probe, "wb") as fh:
                fh.write(b"ok")
            os.remove(probe)
            return os.path.abspath(cand)
        except OSError:
            continue
    raise OSError("Không tìm được thư mục tạm có đường dẫn ASCII cho Illustrator.")


def find_exported_png(directory: str) -> str:
    """Find a non-empty PNG produced by Illustrator inside ``directory`` (recursive).

    ``Export for Screens`` writes to ``<dir>/<scale>x/<artboard name>.png`` whose
    filename may be mangled if the artboard name has Vietnamese characters, so
    Python searches the folder tree instead of trusting a JSX-provided path.
    """
    if not directory or not os.path.isdir(directory):
        return ""
    candidates: List[str] = []
    for root, _dirs, files in os.walk(directory):
        for fname in files:
            if not fname.lower().endswith(".png"):
                continue
            fpath = os.path.join(root, fname)
            try:
                if os.path.isfile(fpath) and os.path.getsize(fpath) > 0:
                    candidates.append(fpath)
            except OSError:
                continue
    if not candidates:
        return ""
    candidates.sort(key=lambda p: (os.path.getsize(p), os.path.getmtime(p)), reverse=True)
    return candidates[0]


def move_file_replace(src: str, dst: str) -> None:
    """Move ``src`` to ``dst``, overwriting an existing destination file."""
    dst_abs = os.path.abspath(dst)
    os.makedirs(os.path.dirname(dst_abs), exist_ok=True)
    try:
        os.replace(src, dst_abs)
    except OSError:
        if os.path.exists(dst_abs):
            try:
                os.remove(dst_abs)
            except OSError:
                pass
        shutil.move(src, dst_abs)


def cleanup_ascii_temp_root(root_dir: str, min_age_seconds: float = 21600.0) -> int:
    """Remove stale scratch directories left under the ASCII temp root after a crash."""
    if not root_dir or not os.path.isdir(root_dir):
        return 0
    now = time.time()
    removed = 0
    for pattern in ("exp_*", "pv_*"):
        for dpath in glob.glob(os.path.join(root_dir, pattern)):
            if not os.path.isdir(dpath):
                continue
            try:
                if (now - os.path.getmtime(dpath)) < min_age_seconds:
                    continue
                shutil.rmtree(dpath, ignore_errors=True)
                removed += 1
            except OSError:
                pass
    return removed


def cleanup_temp_artifacts(temp_dir: str, min_age_seconds: float = 0.0) -> int:
    """Remove stale preview PNGs, working .ai copies and RAR staging dirs from old runs.

    ``min_age_seconds`` protects files that another still-open instance of the app
    created moments ago from being deleted.
    """
    if not temp_dir or not os.path.isdir(temp_dir):
        return 0
    now = time.time()
    removed = 0

    def _is_old_enough(path: str) -> bool:
        if min_age_seconds <= 0:
            return True
        try:
            return (now - os.path.getmtime(path)) >= min_age_seconds
        except OSError:
            return False

    patterns = ("preview_*.png", "*_working_*.ai")
    for pattern in patterns:
        for fpath in glob.glob(os.path.join(temp_dir, pattern)):
            if not _is_old_enough(fpath):
                continue
            try:
                os.remove(fpath)
                removed += 1
            except OSError:
                pass
    for dpath in glob.glob(os.path.join(temp_dir, "rar_staging_*")):
        if os.path.isdir(dpath) and _is_old_enough(dpath):
            shutil.rmtree(dpath, ignore_errors=True)
            removed += 1
    return removed


def check_export_destination(output_dir: str, required_mb: float = 50.0) -> Tuple[bool, str]:
    if not output_dir:
        return False, "Chưa chọn thư mục lưu file RAR."
    try:
        os.makedirs(output_dir, exist_ok=True)
    except OSError as exc:
        return False, f"Không tạo được thư mục xuất: {exc}"

    if not os.access(output_dir, os.W_OK):
        return False, f"Không có quyền ghi vào thư mục: {output_dir}"

    try:
        usage = shutil.disk_usage(output_dir)
        free_mb = usage.free / (1024 * 1024)
        if free_mb < required_mb:
            return False, f"Dung lượng đĩa trống không đủ ({free_mb:.1f} MB). Cần tối thiểu {required_mb:.0f} MB."
    except OSError:
        pass

    return True, ""


def find_rar_executable() -> Optional[str]:
    in_path = shutil.which("rar")
    if in_path:
        return in_path
    for candidate in (
        r"C:\Program Files\WinRAR\Rar.exe",
        r"C:\Program Files (x86)\WinRAR\Rar.exe",
    ):
        if os.path.isfile(candidate):
            return candidate
    return None


def create_rar_from_folder(rar_path: str, staging_dir: str) -> Tuple[bool, str]:
    """Pack all PNG files in staging_dir into a .rar archive using WinRAR CLI.

    The archive is first written to a temporary .rar in the same folder and then
    atomically replaces ``rar_path`` (overwrite is always allowed). If packing
    fails, any existing output RAR is left untouched.
    """
    rar_exe = find_rar_executable()
    if not rar_exe:
        return False, "Không tìm thấy WinRAR (Rar.exe). Vui lòng cài đặt WinRAR để xuất file .rar."

    rar_path = os.path.abspath(rar_path)
    out_dir = os.path.dirname(rar_path)
    os.makedirs(out_dir, exist_ok=True)

    png_files = glob.glob(os.path.join(staging_dir, "*.png"))
    if not png_files:
        return False, "Không có ảnh PNG nào để nén vào file RAR."

    tmp_rar = os.path.join(
        out_dir,
        f".{os.path.basename(rar_path)}.{os.getpid()}.{int(time.time() * 1000)}.tmp.rar",
    )
    safe_remove_file(tmp_rar)
    pattern = os.path.join(staging_dir, "*.png")
    # PNGs are already compressed: store them (-m0) so packing 85 images is almost
    # instant instead of wasting minutes re-compressing incompressible data.
    cmd = [rar_exe, "a", "-ep1", "-m0", "-y", tmp_rar, pattern]
    try:
        # Capture raw bytes: Rar.exe writes console text in the OEM/ANSI codepage,
        # which is not guaranteed to be valid UTF-8 (text=True can crash its reader
        # thread on Vietnamese filenames and deadlock on large archives).
        proc = subprocess.run(
            cmd,
            capture_output=True,
            timeout=600,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if proc.returncode not in (0, 1):
            raw = proc.stderr or proc.stdout or b""
            if isinstance(raw, (bytes, bytearray)):
                err = raw.decode("utf-8", "replace")
            else:
                err = str(raw)
            err = err.strip()[:400]
            return False, f"Lỗi nén RAR (mã {proc.returncode}): {err}"
        if not os.path.isfile(tmp_rar) or os.path.getsize(tmp_rar) <= 0:
            return False, "Không tạo được file .rar đầu ra."
        try:
            os.replace(tmp_rar, rar_path)
        except OSError as exc:
            return False, f"Không thể ghi đè file RAR cũ (file có thể đang được mở): {exc}"
        return True, rar_path
    except Exception as exc:
        return False, f"Lỗi khi chạy Rar.exe: {exc}"
    finally:
        safe_remove_file(tmp_rar)
