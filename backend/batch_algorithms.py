"""
Computer Vision & AI OCR algorithms for student certificate scanning.
Supports:
  - Image orientation normalization, region cropping, contrast/adaptive/inverted preprocessing (OpenCV / Pillow).
  - Multi-engine AI OCR (RapidOCR ONNX -> EasyOCR -> Tesseract) with graceful fallback.
  - Matching student sub-accounts by EITHER MSSV OR Full Name (1 of 2 is sufficient),
    with visual confusable character correction and fuzzy similarity for decorative fonts.
"""

from __future__ import annotations

import base64
import difflib
import io
import re
import unicodedata
from typing import Any, Dict, List, Tuple

from PIL import Image, ImageEnhance, ImageOps

try:
    import numpy as np  # type: ignore
except ImportError:
    np = None  # type: ignore

try:
    import cv2  # type: ignore
except ImportError:
    cv2 = None  # type: ignore

try:
    from rapidocr_onnxruntime import RapidOCR  # type: ignore
except ImportError:
    RapidOCR = None  # type: ignore

try:
    import easyocr  # type: ignore
except ImportError:
    easyocr = None  # type: ignore

try:
    import pytesseract  # type: ignore
except ImportError:
    pytesseract = None  # type: ignore


_RAPID_OCR_INSTANCE = None
_EASY_OCR_INSTANCE = None

NON_NAME_PHRASES_FOLDED = (
    "giay chung nhan",
    "chung nhan",
    "certificate",
    "giay khen",
    "bang khen",
    "truong dai hoc",
    "university",
    "cong nghe",
    "ky thuat",
    "hutech",
    "doan thanh nien",
    "hoi sinh vien",
    "ban chap hanh",
    "da tham gia",
    "da hoan thanh",
    "chuc mung",
    "tran trong",
    "ky ten",
    "chu tich",
    "bi thu",
    "hieu truong",
    "thanh pho ho chi minh",
    "ho chi minh city",
    "cong hoa xa hoi",
    "doc lap tu do hanh phuc",
    "don vi",
    "institute",
    "faculty",
)


def normalize_name(text: str) -> str:
    s = unicodedata.normalize("NFC", str(text or ""))
    return re.sub(r"\s+", " ", s).strip().upper()


def normalize_mssv(text: str) -> str:
    s = unicodedata.normalize("NFC", str(text or ""))
    return re.sub(r"[^A-Za-z0-9]", "", s).upper()


def compact_digit_spacing(text: str) -> str:
    """Nối các nhóm số bị OCR chèn dấu cách/chấm/gạch (vd '2680782002 6' -> '26807820026')."""
    out = str(text or "")
    prev = None
    while out != prev:
        prev = out
        out = re.sub(r"(?<=\d)[\s.\-]+(?=\d)", "", out)
    return out


def compact_digit_value(value: str) -> str:
    raw = str(value or "").strip()
    m = re.search(r"\d{6,14}", compact_digit_spacing(raw))
    if m:
        return m.group(0)
    parts = raw.split()
    return parts[0] if parts else raw


def fix_mssv_confusables(text: str) -> str:
    s = str(text or "").upper()
    s = re.sub(r"[OQĐD]", "0", s)
    s = re.sub(r"[IL|!]", "1", s)
    s = s.replace("Z", "2").replace("S", "5").replace("G", "6").replace("B", "8")
    return re.sub(r"[^A-Z0-9]", "", s)


def normalize_class(text: str) -> str:
    s = unicodedata.normalize("NFC", str(text or ""))
    s = re.sub(r"[\s\-_./]+", "", s)
    return re.sub(r"[^A-Za-z0-9À-Ỹà-ỹ]", "", s).upper()


def fold_no_accents(text: str) -> str:
    s = str(text or "").replace("đ", "d").replace("Đ", "D")
    s = unicodedata.normalize("NFD", s)
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    return re.sub(r"\s+", " ", s).strip().upper()


def fold_for_filter(text: str) -> str:
    s = fold_no_accents(text).lower()
    s = re.sub(r"[^a-z0-9\s]", " ", s)
    return re.sub(r"\s+", " ", s).strip()


# OCR hay nhầm các cặp ký tự này khi đọc mã lớp.
CLASS_CHAR_CONFUSIONS = {"O": "0", "Q": "0", "D": "0", "I": "1", "L": "1", "S": "5", "B": "8", "G": "6", "Z": "2"}


def fold_class_chars(text: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", fold_no_accents(text))


def _class_char_equals(a: str, b: str) -> bool:
    if a == b:
        return True
    return CLASS_CHAR_CONFUSIONS.get(a, a) == CLASS_CHAR_CONFUSIONS.get(b, b)


def class_edit_distance(a: str, b: str) -> int:
    m, n = len(a), len(b)
    if m == 0:
        return n
    if n == 0:
        return m
    prev = list(range(n + 1))
    for i in range(1, m + 1):
        cur = [i] + [0] * n
        for j in range(1, n + 1):
            cur[j] = (
                prev[j - 1]
                if _class_char_equals(a[i - 1], b[j - 1])
                else 1 + min(prev[j - 1], prev[j], cur[j - 1])
            )
        prev = cur
    return prev[n]


def closest_class_window_distance(haystack: str, needle: str) -> int:
    """Khoảng cách sửa nhỏ nhất giữa needle và một cửa sổ cùng độ dài trong haystack (-1 nếu không có)."""
    h, n = str(haystack or ""), str(needle or "")
    if not h or not n or len(h) < len(n):
        return -1
    best = -1
    for i in range(0, len(h) - len(n) + 1):
        d = class_edit_distance(h[i : i + len(n)], n)
        if best < 0 or d < best:
            best = d
            if d == 0:
                break
    return best


def score_known_class_matches(
    compact_text: str, known_classes: Dict[str, str], allow_fuzzy: bool = True
) -> List[Tuple[float, str, int]]:
    """Trả về [(score, normalized_key, distance)] cho các lớp trong DB khớp với text."""
    text = str(compact_text or "")
    results: List[Tuple[float, str, int]] = []
    if not text:
        return results
    probe = text[:900]
    # Chỉ so khớp mờ khi chuỗi có cả chữ và số (tránh tốn thời gian với dòng họ tên/đơn vị).
    fuzzy_possible = bool(re.search(r"\d", text) and re.search(r"[A-Z]", text))
    for norm_key in known_classes:
        key_fold = fold_class_chars(norm_key)
        if len(key_fold) < 4:
            continue
        if key_fold in text:
            results.append((100.0 + len(key_fold) * 10, norm_key, 0))
            continue
        if not allow_fuzzy or not fuzzy_possible or len(probe) < len(key_fold):
            continue
        dist = closest_class_window_distance(probe, key_fold)
        allowed = 2 if len(key_fold) >= 8 else 1
        if dist >= 0 and dist <= allowed:
            results.append((50.0 + len(key_fold) * 10 - dist * 15, norm_key, dist))
    results.sort(key=lambda x: x[0], reverse=True)
    return results


def pick_class_from_line(raw_line: str, known_classes: Dict[str, str], by_mssv: Dict[str, Any]) -> Tuple[float, str, str]:
    """Nhận diện Lớp/Chi hội trong 1 dòng: (score, raw, normalized). Trả về (0, '', '') nếu không thấy."""
    cleaned = re.sub(r"\d{7,}", " ", str(raw_line or ""))
    compact = fold_class_chars(cleaned)
    if not compact:
        return 0.0, "", ""
    scored = score_known_class_matches(compact, known_classes, True)
    if scored:
        score, norm_key, _dist = scored[0]
        return score, known_classes.get(norm_key, norm_key), norm_key
    m = re.search(r"\d{2}[A-Z]{2,6}\d{1,3}[A-Z0-9]*", compact)
    if m and m.group(0) not in by_mssv:
        return 0.5, m.group(0), m.group(0)
    return 0.0, "", ""


def strip_name_prefixes(raw_name: str) -> str:
    s = unicodedata.normalize("NFC", str(raw_name or ""))
    s = re.sub(
        r"^(HỌ VÀ TÊN|HỌ TÊN|SINH VIÊN|HỌC VIÊN|STUDENT|FULL NAME|NAME|BẠN|EM|ÔNG/BÀ|ÔNG|BÀ|ANH|CHỊ|THÍ SINH)\s*[:\-–]?\s*",
        "",
        s,
        flags=re.IGNORECASE,
    )
    return s.strip(" :-–—.,\t\r\n")


def is_likely_non_name(text: str) -> bool:
    folded = fold_for_filter(text)
    if not folded:
        return True
    return any(p in folded for p in NON_NAME_PHRASES_FOLDED)


def get_available_engines() -> Dict[str, bool]:
    return {
        "pillow": True,
        "numpy": np is not None,
        "cv2": cv2 is not None,
        "rapidocr": RapidOCR is not None,
        "easyocr": easyocr is not None,
        "pytesseract": pytesseract is not None,
    }


def _get_rapid_ocr():
    global _RAPID_OCR_INSTANCE
    if RapidOCR is None:
        return None
    if _RAPID_OCR_INSTANCE is None:
        _RAPID_OCR_INSTANCE = RapidOCR()
    return _RAPID_OCR_INSTANCE


def _get_easy_ocr():
    global _EASY_OCR_INSTANCE
    if easyocr is None:
        return None
    if _EASY_OCR_INSTANCE is None:
        _EASY_OCR_INSTANCE = easyocr.Reader(["vi", "en"], gpu=False)
    return _EASY_OCR_INSTANCE


def load_oriented_image(image_bytes: bytes) -> Image.Image:
    img = Image.open(io.BytesIO(image_bytes))
    img = ImageOps.exif_transpose(img)
    if img.mode != "RGB":
        img = img.convert("RGB")
    return img


def preprocess_region(img: Image.Image, box: Tuple[float, float, float, float], mode: str = "enhanced") -> Image.Image:
    w, h = img.size
    x0 = max(0, int(w * box[0]))
    y0 = max(0, int(h * box[1]))
    x1 = min(w, int(w * (box[0] + box[2])))
    y1 = min(h, int(h * (box[1] + box[3])))
    crop = img.crop((x0, y0, max(x0 + 10, x1), max(y0 + 10, y1)))

    cw, ch = crop.size
    if cw < 1400:
        scale = min(3.0, 1400.0 / max(1, cw))
        crop = crop.resize((int(cw * scale), int(ch * scale)), Image.Resampling.LANCZOS)

    if cv2 is not None and np is not None:
        arr = np.array(crop)
        gray = cv2.cvtColor(arr, cv2.COLOR_RGB2GRAY)
        if mode == "inverted":
            inv = 255 - gray
            clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
            return Image.fromarray(clahe.apply(inv)).convert("RGB")
        if mode == "adaptive":
            clahe = cv2.createCLAHE(clipLimit=2.2, tileGridSize=(8, 8))
            norm = clahe.apply(gray)
            bin_img = cv2.adaptiveThreshold(
                norm, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY, 31, 10
            )
            return Image.fromarray(bin_img).convert("RGB")
        clahe = cv2.createCLAHE(clipLimit=1.8, tileGridSize=(8, 8))
        return Image.fromarray(clahe.apply(gray)).convert("RGB")

    gray_pil = crop.convert("L")
    if mode == "inverted":
        gray_pil = ImageOps.invert(gray_pil)
    enhanced_pil = ImageEnhance.Contrast(gray_pil).enhance(1.35 if mode in ("adaptive", "inverted") else 1.18)
    enhanced_pil = ImageEnhance.Sharpness(enhanced_pil).enhance(1.4)
    return enhanced_pil.convert("RGB")


def encode_preview_jpeg(img: Image.Image, max_width: int = 900) -> str:
    copy = img.copy()
    if copy.width > max_width:
        ratio = max_width / float(copy.width)
        copy = copy.resize((max_width, max(1, int(copy.height * ratio))), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    copy.save(buf, format="JPEG", quality=78)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def run_ai_ocr_on_image(img: Image.Image) -> Tuple[str, List[str], str]:
    rapid = _get_rapid_ocr()
    if rapid is not None and np is not None:
        res, _ = rapid(np.array(img))
        lines = [str(item[1]).strip() for item in (res or []) if len(item) >= 2 and str(item[1]).strip()]
        return "\n".join(lines), lines, "rapidocr-onnx"

    easy = _get_easy_ocr()
    if easy is not None and np is not None:
        res = easy.readtext(np.array(img), detail=0)
        lines = [str(x).strip() for x in (res or []) if str(x).strip()]
        return "\n".join(lines), lines, "easyocr"

    if pytesseract is not None:
        text = pytesseract.image_to_string(img, lang="vie+eng")
        lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
        return text, lines, "pytesseract"

    return "", [], "none"


def build_student_index(students: List[Dict[str, Any]]) -> Dict[str, Any]:
    by_mssv: Dict[str, Dict[str, Any]] = {}
    by_norm_name: Dict[str, List[Dict[str, Any]]] = {}
    by_folded_name: Dict[str, List[Dict[str, Any]]] = {}
    by_class: Dict[str, str] = {}
    mssv_lengths = set()
    indexed = []

    for stu in students:
        n_mssv = normalize_mssv(stu.get("mssv", ""))
        n_name = normalize_name(stu.get("name", ""))
        f_name = fold_no_accents(stu.get("name", ""))
        n_class = normalize_class(stu.get("lop", ""))

        if n_mssv:
            by_mssv[n_mssv] = stu
            mssv_lengths.add(len(n_mssv))
        if n_class and n_class not in by_class:
            by_class[n_class] = str(stu.get("lop", "")).strip()
        if n_name:
            by_norm_name.setdefault(n_name, []).append(stu)
        if f_name:
            by_folded_name.setdefault(f_name, []).append(stu)
        if n_name:
            indexed.append(
                {
                    "student": stu,
                    "norm_mssv": n_mssv,
                    "norm_name": n_name,
                    "folded_name": f_name,
                    "filter_name": fold_for_filter(stu.get("name", "")),
                    "norm_class": n_class,
                }
            )

    return {
        "by_mssv": by_mssv,
        "by_norm_name": by_norm_name,
        "by_folded_name": by_folded_name,
        "by_class": by_class,
        "mssv_lengths": mssv_lengths or {8, 9, 10, 11},
        "indexed": indexed,
    }


def extract_fields_from_lines(
    lines: List[str], full_text: str, student_index: Dict[str, Any]
) -> Dict[str, Any]:
    by_mssv = student_index["by_mssv"]
    by_norm_name = student_index["by_norm_name"]
    by_folded_name = student_index["by_folded_name"]
    known_classes: Dict[str, str] = student_index.get("by_class", {})
    mssv_lengths = student_index["mssv_lengths"]

    found_mssvs: List[Tuple[float, str, str]] = []
    found_names: List[Tuple[float, str, str, str]] = []
    found_classes: List[Tuple[float, str, str]] = []

    label_re = re.compile(
        r"(?:Sinh\s*viên|Họ\s*(?:và\s*)?tên|Student|Full\s*name|MSSV|Student\s*ID|Mã\s*(?:số\s*)?(?:sinh\s*viên|SV)|Chi\s*h[ộôoơ]i|Chi\s*hoi|L[ớóôơọòo6]p|Class|Mã\s*l[ớóôơọòo6]p)\s*[:\-–]?\s*",
        re.IGNORECASE,
    )

    for line in lines:
        matches = list(label_re.finditer(line))
        for idx, m in enumerate(matches):
            lbl = fold_for_filter(m.group(0))
            end = matches[idx + 1].start() if idx + 1 < len(matches) else len(line)
            val = line[m.end() : end].strip(" :-–\t")
            if not val:
                continue
            if any(k in lbl for k in ("mssv", "student id", "ma so", "ma sv")):
                tok = compact_digit_value(val)
                cm = normalize_mssv(tok)
                fm = fix_mssv_confusables(tok)
                if cm in by_mssv:
                    found_mssvs.append((2.0, tok, cm))
                elif fm in by_mssv:
                    found_mssvs.append((1.85, tok, fm))
                elif len(cm) >= 6:
                    found_mssvs.append((1.0, tok, cm))
            elif any(k in lbl for k in ("sinh vien", "ho ten", "ho va ten", "student", "full name")):
                cn = strip_name_prefixes(val)
                nn = normalize_name(cn)
                fn = fold_no_accents(cn)
                if 2 <= len(nn.split()) <= 6 and not is_likely_non_name(cn):
                    score = 2.0 if (nn in by_norm_name or fn in by_folded_name) else 1.2
                    found_names.append((score, cn, nn, fn))
            elif any(k in lbl for k in ("chi hoi", "lop", "class")) or re.fullmatch(r"l[0-9o]+p", lbl):
                score, raw_c, norm_c = pick_class_from_line(val, known_classes, by_mssv)
                if norm_c and not norm_c.isdigit():
                    found_classes.append((1.5 + score, raw_c, norm_c))

        # Luôn thử khớp Lớp trong từng dòng: nhãn có thể bị OCR sai dấu,
        # hoặc vùng quét chồng lấn ghép nhãn của dòng khác vào cùng dòng.
        score_c, raw_c, norm_c = pick_class_from_line(line, known_classes, by_mssv)
        if norm_c:
            found_classes.append((score_c, raw_c, norm_c))

        for tok in re.split(r"[\s,;:|/()]+", compact_digit_spacing(line)):
            cm = normalize_mssv(tok)
            fm = fix_mssv_confusables(tok)
            if cm and cm in by_mssv:
                found_mssvs.append((1.8, tok, cm))
            elif fm and fm in by_mssv:
                found_mssvs.append((1.7, tok, fm))
            elif cm.isdigit() and (len(cm) in mssv_lengths or 7 <= len(cm) <= 13):
                found_mssvs.append((0.8, tok, cm))

        if not matches:
            cleaned = re.sub(r"\b\d{7,13}\b", " ", line).strip()
            if sum(c.isdigit() for c in cleaned) <= 1 and not is_likely_non_name(cleaned):
                cn = strip_name_prefixes(cleaned)
                nn = normalize_name(cn)
                fn = fold_no_accents(cn)
                if 2 <= len(nn.split()) <= 6:
                    score = 1.6 if nn in by_norm_name else (1.4 if fn in by_folded_name else 0.7)
                    found_names.append((score, cn, nn, fn))

    norm_full = f" {normalize_name(full_text)} "
    folded_full = f" {fold_no_accents(full_text)} "
    for entry in student_index["indexed"]:
        if entry["norm_mssv"] and re.search(rf"(?:^|[^A-Z0-9]){re.escape(entry['norm_mssv'])}(?:$|[^A-Z0-9])", folded_full):
            found_mssvs.append((1.9, entry["student"]["mssv"], entry["norm_mssv"]))
        if entry["folded_name"] and " " in entry["folded_name"]:
            if entry["norm_name"] and f" {entry['norm_name']} " in norm_full:
                found_names.append((1.7, entry["student"]["name"], entry["norm_name"], entry["folded_name"]))
            elif f" {entry['folded_name']} " in folded_full:
                found_names.append((1.5, entry["folded_name"], entry["folded_name"], entry["folded_name"]))

    # Quét Lớp trên toàn văn bản (kể cả khi nhãn "Lớp/Chi hội" bị OCR sai).
    # Chỉ khớp chính xác ở đây để tránh gợi ý mờ sai trên đoạn văn bản dài.
    compact_full = fold_class_chars(re.sub(r"\d{7,}", " ", full_text))
    for score, norm_key, _dist in score_known_class_matches(compact_full, known_classes, False):
        found_classes.append((score / 100.0, known_classes.get(norm_key, norm_key), norm_key))

    found_mssvs.sort(key=lambda x: x[0], reverse=True)
    found_names.sort(key=lambda x: x[0], reverse=True)

    class_scores: Dict[str, Tuple[float, str]] = {}
    for score, raw_c, norm_c in found_classes:
        if norm_c and (norm_c not in class_scores or score > class_scores[norm_c][0]):
            class_scores[norm_c] = (score, raw_c)

    best_mssv = found_mssvs[0] if found_mssvs else None
    best_name = found_names[0] if found_names else None
    best_class = max(class_scores.values(), key=lambda x: x[0])[1] if class_scores else ""

    return {
        "best_mssv": {"raw": best_mssv[1], "normalized": best_mssv[2]} if best_mssv else None,
        "best_name": {"raw": best_name[1], "normalized": best_name[2], "folded": best_name[3]} if best_name else None,
        "best_class": best_class,
        "ranked_names": [n[1] for n in found_names[:5]],
    }


def match_student(extracted: Dict[str, Any], student_index: Dict[str, Any]) -> Dict[str, Any]:
    by_mssv = student_index["by_mssv"]
    by_norm_name = student_index["by_norm_name"]
    by_folded_name = student_index["by_folded_name"]

    best_mssv = extracted.get("best_mssv")
    best_name = extracted.get("best_name")
    ocr_mssv = best_mssv["normalized"] if best_mssv else ""
    ocr_name = best_name["normalized"] if best_name else ""
    ocr_folded = best_name["folded"] if best_name else ""
    ocr_class = extracted.get("best_class", "")

    exact_name_matches = by_norm_name.get(ocr_name, []) if ocr_name else []
    folded_name_matches = by_folded_name.get(ocr_folded, []) if ocr_folded else []
    effective_name_matches = exact_name_matches if exact_name_matches else folded_name_matches

    if ocr_mssv and ocr_mssv in by_mssv:
        stu = by_mssv[ocr_mssv]
        stu_name_ok = normalize_name(stu.get("name", "")) == ocr_name or fold_no_accents(stu.get("name", "")) == ocr_folded
        conflicts_other = bool(effective_name_matches) and all(s.get("mssv") != stu.get("mssv") for s in effective_name_matches)

        if conflicts_other:
            return {
                "auto_eligible": False,
                "status": "Thông tin mâu thuẫn",
                "method": "Họ tên + MSSV (Mâu thuẫn)",
                "matched_student": None,
                "candidates": [stu] + effective_name_matches,
                "reason": f"MSSV {stu.get('mssv')} thuộc về {stu.get('name')} nhưng tên quét được trùng sinh viên khác.",
            }

        return {
            "auto_eligible": True,
            "status": "Khớp Họ tên + MSSV" if stu_name_ok else "Khớp MSSV",
            "method": "Họ tên + MSSV" if stu_name_ok else "Chỉ MSSV",
            "matched_student": stu,
            "candidates": [stu],
            "reason": "",
        }

    if len(effective_name_matches) == 1:
        stu = effective_name_matches[0]
        return {
            "auto_eligible": True,
            "status": "Khớp Họ tên",
            "method": "Chỉ Họ tên" if exact_name_matches else "Chỉ Họ tên (Không dấu)",
            "matched_student": stu,
            "candidates": effective_name_matches,
            "reason": "",
        }

    if len(effective_name_matches) > 1:
        if ocr_class:
            cls_matches = [s for s in effective_name_matches if normalize_class(s.get("lop", "")) == ocr_class]
            if len(cls_matches) == 1:
                return {
                    "auto_eligible": True,
                    "status": "Khớp Họ tên + Lớp",
                    "method": "Họ tên + Lớp",
                    "matched_student": cls_matches[0],
                    "candidates": cls_matches,
                    "reason": "",
                }
        return {
            "auto_eligible": False,
            "status": "Trùng họ tên",
            "method": "Trùng họ tên",
            "matched_student": None,
            "candidates": effective_name_matches,
            "reason": f"Có {len(effective_name_matches)} sinh viên trùng họ tên '{ocr_name}'.",
        }

    scored: List[Tuple[float, Dict[str, Any], str]] = []
    for cand_raw in extracted.get("ranked_names", [])[:4]:
        fc = fold_for_filter(cand_raw)
        if not fc:
            continue
        for entry in student_index["indexed"]:
            if abs(len(entry["filter_name"]) - len(fc)) > 6:
                continue
            ratio = difflib.SequenceMatcher(None, fc, entry["filter_name"]).ratio()
            if ratio >= 0.76:
                scored.append((ratio, entry["student"], cand_raw))

    if scored:
        scored.sort(key=lambda x: x[0], reverse=True)
        seen = set()
        cands = []
        for r, s, _ in scored:
            if s["mssv"] not in seen:
                seen.add(s["mssv"])
                cands.append((r, s))
            if len(cands) >= 6:
                break
        top_score, top_stu = cands[0]
        clear_lead = len(cands) == 1 or (top_score - cands[1][0] >= 0.08)
        if top_score >= 0.85 and clear_lead:
            return {
                "auto_eligible": True,
                "status": "Khớp Họ tên",
                "method": f"Thị giác CV ({int(top_score * 100)}%)",
                "matched_student": top_stu,
                "candidates": [s for _, s in cands],
                "reason": "",
            }
        return {
            "auto_eligible": False,
            "status": "Chờ xác nhận thủ công",
            "method": "Gợi ý gần đúng",
            "matched_student": None,
            "candidates": [s for _, s in cands],
            "reason": "Tên gần giống nhưng chưa khớp 100%, vui lòng chọn thủ công.",
        }

    return {
        "auto_eligible": False,
        "status": "Không tìm thấy sinh viên",
        "method": "Không khớp",
        "matched_student": None,
        "candidates": [],
        "reason": "Không tìm thấy MSSV hoặc Họ tên phù hợp trong danh sách.",
    }


def scan_certificate_bytes(image_bytes: bytes, students: List[Dict[str, Any]]) -> Dict[str, Any]:
    img = load_oriented_image(image_bytes)
    student_index = build_student_index(students)

    regions = [
        ("middle_overall", (0.04, 0.16, 0.92, 0.66), "enhanced"),
        ("middle_center", (0.06, 0.26, 0.88, 0.42), "adaptive"),
        ("full_image", (0.0, 0.0, 1.0, 1.0), "enhanced"),
        ("full_inverted", (0.0, 0.0, 1.0, 1.0), "inverted"),
    ]

    all_lines: List[str] = []
    all_texts: List[str] = []
    seen_lines = set()
    seen_texts = set()
    used_engine = "none"
    preview_b64 = ""

    for key, box, mode in regions:
        prep = preprocess_region(img, box, mode=mode)
        if key == "middle_overall":
            preview_b64 = encode_preview_jpeg(prep)

        text, lines, engine = run_ai_ocr_on_image(prep)
        if engine != "none":
            used_engine = engine
        if text:
            text_key = fold_for_filter(text)
            if text_key not in seen_texts:
                seen_texts.add(text_key)
                all_texts.append(text)
        # Các vùng quét chồng lấn nhau -> bỏ các dòng bị đọc lặp lại.
        for ln in lines:
            line_key = fold_for_filter(ln)
            if line_key and line_key not in seen_lines:
                seen_lines.add(line_key)
                all_lines.append(ln)

        extracted = extract_fields_from_lines(all_lines, "\n".join(all_texts), student_index)
        match = match_student(extracted, student_index)
        if match["auto_eligible"]:
            return {
                "ok": True,
                "engine": used_engine,
                "engines_available": get_available_engines(),
                "preprocessed_preview": preview_b64,
                "extracted": {
                    "name": extracted["best_name"]["raw"] if extracted["best_name"] else "",
                    "mssv": extracted["best_mssv"]["raw"] if extracted["best_mssv"] else "",
                    "lop": extracted["best_class"],
                    "raw_text": "\n".join(all_texts),
                },
                "match": match,
            }

    extracted = extract_fields_from_lines(all_lines, "\n".join(all_texts), student_index)
    match = match_student(extracted, student_index)
    return {
        "ok": True,
        "engine": used_engine,
        "engines_available": get_available_engines(),
        "preprocessed_preview": preview_b64,
        "extracted": {
            "name": extracted["best_name"]["raw"] if extracted["best_name"] else "",
            "mssv": extracted["best_mssv"]["raw"] if extracted["best_mssv"] else "",
            "lop": extracted["best_class"],
            "raw_text": "\n".join(all_texts),
        },
        "match": match,
    }

