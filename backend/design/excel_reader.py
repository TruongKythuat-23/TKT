import re
import unicodedata
from dataclasses import dataclass, field
from typing import List, Dict, Optional, Tuple
import openpyxl


def _normalize_header(text: str) -> str:
    if not text:
        return ""
    s = unicodedata.normalize("NFD", str(text))
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    s = s.replace("đ", "d").replace("Đ", "D")
    s = re.sub(r"[^a-zA-Z0-9]+", " ", s).strip().lower()
    return s


_INVISIBLE_CHARS_RE = re.compile(r"[\u200b-\u200d\ufeff]")
_WHITESPACE_RE = re.compile(r"\s+")


def _clean_text(value: str) -> str:
    """Clean hidden Unicode characters / extra whitespace while keeping Vietnamese."""
    if value is None:
        return ""
    s = unicodedata.normalize("NFC", str(value))
    s = _INVISIBLE_CHARS_RE.sub("", s)
    s = s.replace("\u00a0", " ")
    return _WHITESPACE_RE.sub(" ", s).strip()


def _format_cell_value(cell) -> str:
    """Preserve Vietnamese text and leading zeros in numeric cells with zero-padded formats."""
    val = cell.value
    if val is None:
        return ""
    if isinstance(val, str):
        return _clean_text(val)
    if isinstance(val, (int, float)):
        # Handle integer values (avoid trailing .0 for whole numbers)
        if isinstance(val, float) and val.is_integer():
            int_val = int(val)
        elif isinstance(val, int):
            int_val = val
        else:
            return _clean_text(str(val))

        fmt = str(cell.number_format or "").strip()
        # Check if number format is pure zero padding like "0000000000"
        if fmt and re.fullmatch(r"0+", fmt):
            return str(int_val).zfill(len(fmt))
        return str(int_val)
    return _clean_text(str(val))


@dataclass
class StudentRecord:
    row_index: int          # 0-based index in list
    excel_row: int          # 1-based row number in Excel
    name: str = ""
    mssv: str = ""
    lop: str = ""
    raw_data: Dict[str, str] = field(default_factory=dict)
    status: str = "Chờ xử lý"
    output_path: str = ""
    error_message: str = ""
    has_missing_data: bool = False
    is_duplicate_mssv: bool = False
    selected: bool = True


class ExcelReader:
    """Read-only Excel reader preserving Vietnamese Unicode and leading zeros."""

    @staticmethod
    def get_sheet_names(file_path: str) -> List[str]:
        wb = openpyxl.load_workbook(file_path, read_only=True, data_only=True)
        try:
            return list(wb.sheetnames)
        finally:
            wb.close()

    @staticmethod
    def read_sheet(file_path: str, sheet_name: str) -> Tuple[List[str], List[Dict[str, str]]]:
        wb = openpyxl.load_workbook(file_path, read_only=True, data_only=True)
        try:
            if sheet_name not in wb.sheetnames:
                raise ValueError(f"Không tìm thấy sheet '{sheet_name}' trong file Excel.")
            ws = wb[sheet_name]
            rows_iter = ws.iter_rows(values_only=False)
            header_row = next(rows_iter, None)
            if not header_row:
                return [], []

            headers: List[str] = []
            seen: Dict[str, int] = {}
            for idx, cell in enumerate(header_row):
                h = _format_cell_value(cell)
                if not h:
                    h = f"Cột {idx + 1}"
                if h in seen:
                    seen[h] += 1
                    h = f"{h} ({seen[h]})"
                else:
                    seen[h] = 1
                headers.append(h)

            records: List[Dict[str, str]] = []
            for row in rows_iter:
                row_dict: Dict[str, str] = {}
                is_empty_row = True
                for idx, h in enumerate(headers):
                    val = _format_cell_value(row[idx]) if idx < len(row) else ""
                    if val:
                        is_empty_row = False
                    row_dict[h] = val
                if not is_empty_row:
                    records.append(row_dict)

            return headers, records
        finally:
            wb.close()

    @staticmethod
    def detect_columns(headers: List[str]) -> Dict[str, str]:
        """Auto-detect Họ và tên, MSSV, Lớp columns using scored Vietnamese-aware patterns."""
        header_patterns: Dict[str, List[Tuple[str, int]]] = {
            "name": [
                (r"^ho va ten$", 100),
                (r"^ho ten$", 100),
                (r"^full ?name$", 100),
                (r"^ho va ten dem va ten$", 98),
                (r"^ho ten dem va ten$", 98),
                (r"^ho ten (sinh vien|hoc sinh|sv)$", 98),
                (r"^(ho|ten) (sinh vien|hoc sinh|sv)$", 96),
                (r"\bho va ten\b", 94),
                (r"\bho ten\b", 90),
                (r"\bfull ?name\b", 92),
                (r"\bten sinh vien\b", 88),
                (r"^ten$", 64),
                (r"^ho$", 60),
                (r"\bname\b", 72),
            ],
            "mssv": [
                (r"^mssv$", 100),
                (r"^msv$", 100),
                (r"^ma so sinh vien$", 100),
                (r"^ma sinh vien$", 100),
                (r"^ma so sv$", 100),
                (r"^ma sv$", 100),
                (r"^masv$", 100),
                (r"^student ?id$", 98),
                (r"^student ?code$", 96),
                (r"\bmssv\b", 96),
                (r"\bmsv\b", 94),
                (r"\bma so sinh vien\b", 94),
                (r"\bma sinh vien\b", 92),
                (r"\bma so sv\b", 92),
                (r"\bma sv\b", 92),
                (r"\bmasv\b", 92),
                (r"\bstudent ?id\b", 92),
                (r"\bstudent ?code\b", 88),
            ],
            "lop": [
                (r"^lop$", 100),
                (r"^lop hoc$", 100),
                (r"^ten lop$", 100),
                (r"^class$", 100),
                (r"^class ?name$", 96),
                (r"^ma lop$", 96),
                (r"^lop hanh chinh$", 98),
                (r"\bten lop\b", 96),
                (r"\blop hoc\b", 94),
                (r"\blop hanh chinh\b", 94),
                (r"\bclass\b", 90),
                (r"\bma lop\b", 90),
                (r"\blop\b", 88),
            ],
        }

        scored: List[Tuple[int, int, str, str]] = []
        for idx, h in enumerate(headers):
            norm = _normalize_header(h)
            if not norm:
                continue
            for key, patterns in header_patterns.items():
                best = 0
                for pattern, score in patterns:
                    if re.search(pattern, norm):
                        best = max(best, score)
                if best > 0:
                    scored.append((best, -idx, key, h))

        # Highest-confidence matches first; each field/column is used at most once.
        scored.sort(reverse=True)
        detected = {"name": "", "mssv": "", "lop": ""}
        used_headers: set = set()
        for _score, _neg_idx, key, header in scored:
            if detected[key] or header in used_headers:
                continue
            detected[key] = header
            used_headers.add(header)
        return detected

    @staticmethod
    def build_student_records(
        raw_rows: List[Dict[str, str]],
        col_name: str,
        col_mssv: str,
        col_lop: str,
        required_fields: Optional[set] = None,
    ) -> List[StudentRecord]:
        students: List[StudentRecord] = []
        mssv_counts: Dict[str, int] = {}
        req = required_fields if required_fields is not None else {"name", "mssv", "lop"}

        for idx, row in enumerate(raw_rows):
            name = _clean_text(row.get(col_name, "")) if col_name else ""
            mssv = _clean_text(row.get(col_mssv, "")) if col_mssv else ""
            # MSSV never contains spaces; removing them avoids odd filenames/lookup errors.
            mssv = re.sub(r"\s+", "", mssv)
            lop = _clean_text(row.get(col_lop, "")) if col_lop else ""
            if mssv:
                key = mssv.upper()
                mssv_counts[key] = mssv_counts.get(key, 0) + 1

            missing = (
                ("name" in req and not name)
                or ("mssv" in req and not mssv)
                or ("lop" in req and not lop)
            )
            if not req:
                missing = not (name or mssv or lop)
            rec = StudentRecord(
                row_index=idx,
                excel_row=idx + 2,
                name=name,
                mssv=mssv,
                lop=lop,
                raw_data=row,
                has_missing_data=missing,
                status="Thiếu dữ liệu" if missing else "Chờ xử lý",
            )
            students.append(rec)

        for rec in students:
            if rec.mssv and mssv_counts.get(rec.mssv.upper(), 0) > 1:
                rec.is_duplicate_mssv = True
                if not rec.has_missing_data:
                    rec.status = "Trùng MSSV"

        return students
