from dataclasses import dataclass, field, asdict
from typing import Optional, List, Dict, Any


@dataclass
class TextFrameRef:
    uuid: str = ""
    frame_index: int = -1
    name: str = ""
    layer_name: str = ""
    layer_path: str = ""
    contents: str = ""
    font_name: str = ""
    font_family: str = ""
    font_style: str = ""
    font_size: float = 12.0
    tracking: float = 0.0
    color_rgb: List[int] = field(default_factory=lambda: [0, 0, 0])
    color_hex: str = "#000000"
    justification: str = "LEFT"
    left: float = 0.0
    top: float = 0.0
    width: float = 0.0
    height: float = 0.0
    visible_bounds: List[float] = field(default_factory=lambda: [0.0, 0.0, 0.0, 0.0])
    norm_bounds: List[float] = field(default_factory=lambda: [0.0, 0.0, 0.0, 0.0])

    @classmethod
    def from_jsx(cls, data: Dict[str, Any]) -> "TextFrameRef":
        return cls(
            uuid=str(data.get("uuid", "")),
            frame_index=int(data.get("frameIndex", -1)),
            name=str(data.get("name", "")),
            layer_name=str(data.get("layerName", "")),
            layer_path=str(data.get("layerPath", "")),
            contents=str(data.get("contents", "")),
            font_name=str(data.get("fontName", "")),
            font_family=str(data.get("fontFamily", "")),
            font_style=str(data.get("fontStyle", "")),
            font_size=float(data.get("fontSize", 12.0)),
            tracking=float(data.get("tracking", 0.0)),
            color_rgb=list(data.get("colorRgb", [0, 0, 0])),
            color_hex=str(data.get("colorHex", "#000000")),
            justification=str(data.get("justification", "LEFT")),
            left=float(data.get("left", 0.0)),
            top=float(data.get("top", 0.0)),
            width=float(data.get("width", 0.0)),
            height=float(data.get("height", 0.0)),
            visible_bounds=list(data.get("visibleBounds", [0.0, 0.0, 0.0, 0.0])),
            norm_bounds=list(data.get("normBounds", [0.0, 0.0, 0.0, 0.0])),
        )

    def to_jsx_ref(self) -> Dict[str, Any]:
        return {
            "uuid": self.uuid,
            "frameIndex": self.frame_index,
            "name": self.name,
            "layerName": self.layer_name,
            "origFontSize": self.font_size,
            "origWidth": self.width,
            "origLeft": self.left,
            "origTop": self.top,
            "origJustification": self.justification,
        }

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "TextFrameRef":
        return cls(**data)


@dataclass
class FieldMapping:
    field_key: str          # "name", "mssv", "lop"
    display_label: str      # "Họ và tên", "MSSV", "Lớp"
    excel_column: str = ""
    text_frame: Optional[TextFrameRef] = None
    linked: bool = False
    alignment: str = ""     # "", "LEFT", "CENTER", "RIGHT"
    scan_bounds: Optional[List[float]] = None  # [x0, y0, x1, y1] normalized 0..1

    def is_valid(self) -> bool:
        return bool(self.excel_column and self.text_frame and self.linked)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "field_key": self.field_key,
            "display_label": self.display_label,
            "excel_column": self.excel_column,
            "text_frame": self.text_frame.to_dict() if self.text_frame else None,
            "linked": self.linked,
            "alignment": self.alignment,
            "scan_bounds": list(self.scan_bounds) if self.scan_bounds else None,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "FieldMapping":
        tf_data = data.get("text_frame")
        sb = data.get("scan_bounds")
        return cls(
            field_key=data["field_key"],
            display_label=data["display_label"],
            excel_column=data.get("excel_column", ""),
            text_frame=TextFrameRef.from_dict(tf_data) if tf_data else None,
            linked=bool(data.get("linked", False)),
            alignment=str(data.get("alignment", "")),
            scan_bounds=list(sb) if isinstance(sb, list) and len(sb) == 4 else None,
        )


class MappingConfig:
    def __init__(self):
        self.fields: Dict[str, FieldMapping] = {
            "name": FieldMapping(field_key="name", display_label="Họ và tên"),
            "mssv": FieldMapping(field_key="mssv", display_label="MSSV"),
            "lop": FieldMapping(field_key="lop", display_label="Lớp"),
        }

    def all_linked(self) -> bool:
        return all(f.is_valid() for f in self.fields.values())

    def any_linked(self) -> bool:
        return any(f.is_valid() for f in self.fields.values())

    def missing_fields(self) -> List[str]:
        return [f.display_label for f in self.fields.values() if not f.is_valid()]

    def to_jsx_mappings(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        for k, fm in self.fields.items():
            if fm.text_frame:
                ref = fm.text_frame.to_jsx_ref()
                if fm.alignment:
                    ref["origJustification"] = fm.alignment
                if fm.scan_bounds and len(fm.scan_bounds) == 4:
                    ref["scanBounds"] = list(fm.scan_bounds)
                out[k] = ref
        return out

    def to_dict(self) -> Dict[str, Any]:
        return {k: v.to_dict() for k, v in self.fields.items()}

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "MappingConfig":
        cfg = cls()
        for k, v in data.items():
            if k in cfg.fields:
                cfg.fields[k] = FieldMapping.from_dict(v)
        return cfg
