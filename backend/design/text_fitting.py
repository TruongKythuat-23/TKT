from dataclasses import dataclass, asdict
from typing import Dict, Any


@dataclass
class TextFittingConfig:
    auto_shrink_name: bool = True
    min_font_size_pt: float = 10.0

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "TextFittingConfig":
        return cls(
            auto_shrink_name=bool(data.get("auto_shrink_name", True)),
            min_font_size_pt=float(data.get("min_font_size_pt", 10.0)),
        )
