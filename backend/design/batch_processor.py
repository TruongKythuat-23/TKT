import os
from typing import Dict, List, Optional

from .excel_reader import StudentRecord
from .png_exporter import ExportConfig, format_student_png_filename


class BatchProcessor:
    """Manages batch slicing (1..10), independent cursor, pause/resume/stop state."""

    def __init__(self, batch_size: int = 10):
        self.batch_size = max(1, min(10, batch_size))
        self.cursor_index: int = 0
        self.total_count: int = 0
        self.is_running: bool = False
        self.is_paused: bool = False
        self.stop_requested: bool = False

    def set_batch_size(self, size: int) -> None:
        self.batch_size = max(1, min(10, int(size)))

    @staticmethod
    def build_target_indices(students: List[StudentRecord], only_selected: bool = False) -> List[int]:
        """Return every valid row.

        ``only_selected`` is kept only for backwards compatibility: the app always
        processes all rows that have complete data (the "only selected rows" export
        option was removed).
        """
        indices: List[int] = []
        for idx, st in enumerate(students):
            if st.has_missing_data:
                continue
            indices.append(idx)
        return indices

    @staticmethod
    def prepare_batch_payload(
        students: List[StudentRecord],
        indices: List[int],
        export_cfg: Optional[ExportConfig],
        auto_shrink_name: bool,
        min_font_size: float,
        do_export: bool,
        output_paths: Optional[Dict[int, str]] = None,
        export_dirs: Optional[Dict[int, str]] = None,
    ) -> list:
        payload_records = []
        for idx in indices:
            st = students[idx]
            out_path = ""
            export_dir = ""
            if do_export and export_cfg:
                if output_paths and idx in output_paths:
                    out_path = os.path.abspath(output_paths[idx])
                else:
                    fname = format_student_png_filename(st)
                    out_path = os.path.abspath(os.path.join(export_cfg.output_dir, fname))
            if do_export and export_dirs and idx in export_dirs:
                # ASCII-only per-record folder that Illustrator writes to; Python
                # moves the resulting PNG to the final Unicode ``outputPath``.
                export_dir = os.path.abspath(export_dirs[idx])
            payload_records.append({
                "rowIndex": idx,
                "name": st.name,
                "mssv": st.mssv,
                "lop": st.lop,
                "outputPath": out_path,
                "exportDir": export_dir,
                "ppi": export_cfg.ppi if export_cfg else 300,
                "autoShrinkName": auto_shrink_name,
                "minFontSize": min_font_size,
            })
        return payload_records
