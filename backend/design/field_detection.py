"""Robust recognition of Họ và tên / MSSV / Lớp placeholders in Illustrator TextFrames."""

import re
import unicodedata
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

from .text_mapping import TextFrameRef

FIELD_ORDER = ("name", "mssv", "lop")
FIELD_LABELS = {"name": "Họ và tên", "mssv": "MSSV", "lop": "Lớp"}

# Patterns operate on normalized text (lowercase, no diacritics, spaces only).
_PATTERNS: Dict[str, List[Tuple[str, int]]] = {
    "name": [
        (r"^ho va ten$", 100),
        (r"^ho ten$", 98),
        (r"^full ?name$", 98),
        (r"^ho va ten dem va ten$", 98),
        (r"^ho ten (sinh vien|hoc sinh|sv)$", 96),
        (r"^(ho|ten) (sinh vien|hoc sinh|sv)$", 94),
        (r"^ho va ten\b", 92),
        (r"\bho va ten\b", 90),
        (r"\bfull ?name\b", 90),
        (r"\bho ten\b", 86),
        (r"\bten sinh vien\b", 86),
        (r"^ten\b", 66),
    ],
    "mssv": [
        (r"^mssv$", 100),
        (r"^msv$", 100),
        (r"^ma so sinh vien$", 100),
        (r"^ma sinh vien$", 98),
        (r"^ma sv$", 98),
        (r"^masv$", 98),
        (r"^student ?id$", 96),
        (r"^student ?code$", 92),
        (r"\bmssv\b", 92),
        (r"\bmsv\b", 90),
        (r"\bma so sinh vien\b", 90),
        (r"\bma sinh vien\b", 88),
        (r"\bma sv\b", 88),
        (r"\bmasv\b", 88),
        (r"\bstudent ?id\b", 86),
        (r"\bstudent ?code\b", 82),
        # Bare numbers are too easy to confuse with certificate serials/dates, so
        # keep them below auto-detect threshold instead of silently linking them.
        (r"^\d{6,12}$", 55),
    ],
    "lop": [
        (r"^lop$", 100),
        (r"^lop hoc$", 98),
        (r"^ten lop$", 98),
        (r"^class$", 98),
        (r"^class ?name$", 94),
        (r"^ma lop$", 92),
        (r"^lop hanh chinh$", 94),
        (r"\blop hoc\b", 90),
        (r"\bten lop\b", 90),
        (r"\blop hanh chinh\b", 90),
        (r"\bma lop\b", 88),
        (r"\bclass\b", 86),
        (r"\blop\b", 84),
    ],
}


def normalize_for_match(text: str) -> str:
    """Lowercase, strip Vietnamese diacritics and punctuation for stable matching."""
    if not text:
        return ""
    s = unicodedata.normalize("NFD", str(text))
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    s = s.replace("đ", "d").replace("Đ", "D")
    s = re.sub(r"[^a-zA-Z0-9]+", " ", s)
    return " ".join(s.lower().split())


def score_frame_for_field(field_key: str, frame: TextFrameRef) -> int:
    """Return a confidence score (0..100) that a TextFrame belongs to a field."""
    patterns = _PATTERNS.get(field_key, [])
    if not patterns:
        return 0

    sources = [
        (normalize_for_match(frame.contents), 1.0),
        (normalize_for_match(frame.name), 0.94),
        (normalize_for_match(frame.layer_name), 0.65),
    ]
    best = 0
    for text, weight in sources:
        if not text:
            continue
        for pattern, score in patterns:
            if re.search(pattern, text):
                best = max(best, int(round(score * weight)))
    return min(100, best)


def best_field_for_frame(frame: TextFrameRef) -> Tuple[str, int]:
    """Return the most likely field for a frame and its score."""
    best_key = ""
    best_score = 0
    for key in FIELD_ORDER:
        sc = score_frame_for_field(key, frame)
        if sc > best_score:
            best_key = key
            best_score = sc
    return best_key, best_score


def frame_identity(frame: Optional[TextFrameRef]) -> str:
    """Stable identifier for a TextFrame inside one Illustrator document."""
    if frame is None:
        return ""
    if frame.uuid:
        return "uuid:" + frame.uuid
    return f"idx:{frame.frame_index}:{frame.layer_name}:{frame.name}"


def same_text_frame(a: Optional[TextFrameRef], b: Optional[TextFrameRef]) -> bool:
    if a is None or b is None:
        return False
    if a.uuid and b.uuid:
        return a.uuid == b.uuid
    return (
        a.frame_index == b.frame_index
        and a.layer_name == b.layer_name
        and a.name == b.name
    )


def resolve_text_frame_ref(ref: Optional[TextFrameRef], frames: List[TextFrameRef]) -> Optional[TextFrameRef]:
    """Find the live TextFrame in the current document matching a saved mapping ref.

    Returns the fresh frame object (so bounds/font data is up to date) or ``None``
    if the saved TextFrame no longer exists in the opened document.
    """
    if ref is None or not frames:
        return None
    if ref.uuid:
        # UUID is authoritative: if it is not in the current document the old link is stale.
        for frame in frames:
            if frame.uuid and frame.uuid == ref.uuid:
                return frame
        return None
    if 0 <= ref.frame_index < len(frames):
        cand = frames[ref.frame_index]
        if (not ref.layer_name or cand.layer_name == ref.layer_name) and (
            not ref.name or cand.name == ref.name
        ):
            return cand
    if ref.name:
        for frame in frames:
            if frame.name == ref.name and (
                not ref.layer_name or frame.layer_name == ref.layer_name
            ):
                return frame
    return None


def mismatch_for_field(field_key: str, frame: Optional[TextFrameRef]) -> Optional[Tuple[str, int, int]]:
    """Return ``(other_field, other_score, own_score)`` when a frame clearly looks like another field.

    The original placeholder text/name of the frame is checked, so a frame whose
    template content says "MSSV" but is linked to "Họ và tên" is flagged before export.
    """
    if frame is None:
        return None
    other_key, other_score = best_field_for_frame(frame)
    if not other_key or other_key == field_key:
        return None
    own_score = score_frame_for_field(field_key, frame)
    if other_score >= 80 and other_score >= own_score + 15:
        return other_key, other_score, own_score
    return None


@dataclass
class TextFrameDetectionResult:
    assigned: Dict[str, TextFrameRef] = field(default_factory=dict)
    ambiguous: Dict[str, List[TextFrameRef]] = field(default_factory=dict)
    candidates: Dict[str, List[Tuple[TextFrameRef, int]]] = field(default_factory=dict)


def detect_text_frames(
    frames: List[TextFrameRef],
    min_score: int = 65,
) -> TextFrameDetectionResult:
    """Detect unique placeholder TextFrames for each field without guessing on ties.

    - A field is auto-assigned only when its best candidate is clearly better than
      the runner-up and the frame is not claimed by a higher-confidence field.
    - Ties / ambiguous frames are returned in ``ambiguous`` so the UI can ask the
      user to pick manually instead of silently mapping the wrong frame.
    """
    result = TextFrameDetectionResult()

    ranked: Dict[str, List[Tuple[TextFrameRef, int]]] = {}
    for key in FIELD_ORDER:
        items: List[Tuple[TextFrameRef, int]] = []
        for frame in frames:
            sc = score_frame_for_field(key, frame)
            if sc >= min_score:
                items.append((frame, sc))
        items.sort(key=lambda item: (-item[1], item[0].frame_index))
        ranked[key] = items
        result.candidates[key] = items

    for key in FIELD_ORDER:
        items = ranked[key]
        if not items:
            continue
        top_score = items[0][1]
        if len(items) > 1 and items[1][1] >= top_score - 2:
            result.ambiguous[key] = [f for f, sc in items if sc >= top_score - 2]

    # Greedy global assignment: highest scores first, one frame per field.
    pairs: List[Tuple[int, int, str, TextFrameRef]] = []
    for key in FIELD_ORDER:
        if key in result.ambiguous:
            continue
        items = ranked[key]
        if items:
            frame, sc = items[0]
            pairs.append((sc, -frame.frame_index, key, frame))
    pairs.sort(key=lambda item: (item[0], item[1]), reverse=True)

    used_frames: set = set()
    for _score, _neg_idx, key, frame in pairs:
        if key in result.assigned:
            continue
        ident = frame_identity(frame)
        if ident in used_frames:
            # Best candidate was taken by a more confident field -> do not guess.
            result.ambiguous.setdefault(key, []).append(frame)
            continue
        result.assigned[key] = frame
        used_frames.add(ident)

    return result
