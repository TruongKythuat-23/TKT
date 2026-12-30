# DiemdanhTKT — Hệ thống điểm danh Trường Kỹ thuật HUTECH

Web điểm danh sinh viên (HTML/CSS/JS tĩnh + Supabase), kèm server Python OCR/NFC và app Android đọc thẻ NFC.

## Cấu trúc thư mục

```
DiemdanhTKT/
├── index.html                  # Entry duy nhất của web (để ở gốc cho GitHub Pages)
├── qr-checkin.html             # Trang công khai: sinh viên quét mã QR và gửi điểm danh
├── assets/
│   ├── css/
│   │   ├── diem_danh.css       # Giao diện Excel
│   │   └── design.css          # Giao diện tab Design (Web Canvas)
│   ├── img/hutech-tkt-logo.jpg # Logo
│   └── js/
│       ├── students_data.js    # Dữ liệu sinh viên mặc định (migration)
│       ├── supabase-config.js  # Cấu hình SUPABASE_URL / ANON_KEY
│       ├── supabase-service.js # Auth, Realtime, Storage...
│       ├── migration.js        # Migration dữ liệu cũ lên Supabase
│       ├── ocr-upload.js       # Upload giấy chứng nhận + OCR
│       ├── qr-attendance.js    # Điểm danh bằng QR (quét thẻ/MSSV)
│       ├── qr-session.js       # Tạo mã QR phiên điểm danh (2 phút, tự làm mới)
│       ├── qr-checkin.js       # Xử lý form quét QR trên điện thoại sinh viên
│       ├── nfc-attendance.js   # Điểm danh bằng NFC
│       └── design.js           # Tạo chứng nhận hàng loạt trên Web Canvas (PNG/ZIP)
├── backend/                    # Server Python (Flask)
│   ├── batch_upload_server.py  # CV AI Server — cổng 5055 (/api/cv/scan)
│   ├── batch_algorithms.py     # Thuật toán OCR/match sinh viên
│   ├── nfc_bridge_server.py    # NFC Bridge Server — cổng 5056
│   └── requirements.txt
├── database/
│   ├── supabase-schema.sql          # Tạo bảng, RLS, Storage bucket, Realtime
│   ├── supabase-nfc-migration.sql   # Bảng gán thẻ NFC
│   ├── supabase-qr-attendance.sql   # Bảng + RPC cho phiên điểm danh bằng mã QR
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
- **Điểm danh bằng Mã QR phiên:** chạy `database/supabase-qr-attendance.sql` trong Supabase SQL Editor, deploy web lên HTTPS (GitHub Pages), rồi mở **Điểm danh → 🧾 Mã QR**. Sinh viên quét mã bằng điện thoại và điền Họ tên, MSSV, Lớp; quản trị viên bấm **Khóa và xác nhận** để ghi điểm danh. Mã có hiệu lực 2 phút và tự làm mới.
- **🎨 Design (Web Canvas):** chạy hoàn toàn trên trình duyệt (không cần cài Adobe Illustrator hay chạy server `.bat`). Admin tải ảnh mẫu chứng nhận (PNG/JPG/WebP/SVG) + file Excel danh sách sinh viên, kéo thả chỉnh vị trí/phông chữ/màu sắc trực tiếp trên Canvas và xuất hàng loạt ảnh PNG hoặc file ZIP.

Chi tiết xem trong `docs/`.
