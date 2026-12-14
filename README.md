# DiemdanhTKT — Hệ thống điểm danh Trường Kỹ thuật HUTECH

Web điểm danh sinh viên (HTML/CSS/JS tĩnh + Supabase), kèm server Python OCR/NFC và app Android đọc thẻ NFC.

## Cấu trúc thư mục

```
DiemdanhTKT/
├── index.html                  # Entry duy nhất của web (để ở gốc cho GitHub Pages)
├── assets/
│   ├── css/diem_danh.css       # Giao diện Excel
│   ├── img/hutech-tkt-logo.jpg # Logo
│   └── js/
│       ├── students_data.js    # Dữ liệu sinh viên mặc định (migration)
│       ├── supabase-config.js  # Cấu hình SUPABASE_URL / ANON_KEY
│       ├── supabase-service.js # Auth, Realtime, Storage...
│       ├── migration.js        # Migration dữ liệu cũ lên Supabase
│       ├── ocr-upload.js       # Upload giấy chứng nhận + OCR
│       ├── qr-attendance.js    # Điểm danh bằng QR
│       └── nfc-attendance.js   # Điểm danh bằng NFC
├── backend/                    # Server Python (Flask)
│   ├── batch_upload_server.py  # CV AI Server — cổng 5055 (/api/cv/scan)
│   ├── batch_algorithms.py     # Thuật toán OCR/match sinh viên
│   ├── nfc_bridge_server.py    # NFC Bridge Server — cổng 5056
│   └── requirements.txt
├── database/
│   ├── supabase-schema.sql          # Tạo bảng, RLS, Storage bucket, Realtime
│   ├── supabase-nfc-migration.sql   # Bảng gán thẻ NFC
│   └── supabase-security-hardening.sql # Siết quyền anon, chống dò ID, chống nâng quyền
├── scripts/                    # File .bat khởi động (chạy từ thư mục gốc dự án)
│   ├── start_python_server.bat # Chạy CV AI Server (5055)
│   ├── start_nfc_server.bat    # Chạy NFC Bridge Server (5056)
│   └── setup_adb_reverse.bat   # adb reverse 5056 cho app Android
├── docs/
│   ├── HUONG_DAN_TRIEN_KHAI.md # Triển khai Supabase + GitHub Pages
│   ├── HUONG_DAN_NFC.md        # Hướng dẫn điểm danh NFC
│   └── SECURITY.md            # Các lớp bảo mật & checklist triển khai
└── android/android-nfc-reader/ # App Android đọc thẻ NFC
```

## Chạy nhanh

- **Web:** mở `index.html` (hoặc deploy như GitHub Pages ở thư mục gốc). Điền `SUPABASE_URL`/`SUPABASE_ANON_KEY` trong `assets/js/supabase-config.js` trước khi dùng.
- **CV AI Server:** `pip install -r backend/requirements.txt` rồi chạy `scripts/start_python_server.bat` (cổng 5055).
- **NFC Bridge:** chạy `scripts/start_nfc_server.bat` (cổng 5056); nối điện thoại bằng `scripts/setup_adb_reverse.bat` nếu dùng USB ADB.

Chi tiết xem trong `docs/`.
