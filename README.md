# DiemdanhTKT — Hệ thống điểm danh Trường Kỹ thuật HUTECH

Web điểm danh sinh viên (HTML/CSS/JS tĩnh + Supabase), kèm server Python OCR/NFC và app Android đọc thẻ NFC.

## Cấu trúc thư mục

```
DiemdanhTKT/
├── index.html                  # Entry duy nhất của web (để ở gốc cho GitHub Pages)
├── qr-checkin.html             # Trang công khai: sinh viên quét mã QR và gửi điểm danh
├── assets/
│   ├── css/diem_danh.css       # Giao diện Excel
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
│       └── nfc-attendance.js   # Điểm danh bằng NFC
├── backend/                    # Server Python (Flask)
│   ├── batch_upload_server.py  # CV AI Server — cổng 5055 (/api/cv/scan)
│   ├── batch_algorithms.py     # Thuật toán OCR/match sinh viên
│   ├── nfc_bridge_server.py    # NFC Bridge Server — cổng 5056
│   ├── design_server.py        # Design Backend (Adobe Illustrator) — cổng 5057
│   ├── design/                 # Engine điều khiển Illustrator + JSX
│   └── requirements.txt
├── database/
│   ├── supabase-schema.sql          # Tạo bảng, RLS, Storage bucket, Realtime
│   ├── supabase-nfc-migration.sql   # Bảng gán thẻ NFC
│   ├── supabase-qr-attendance.sql   # Bảng + RPC cho phiên điểm danh bằng mã QR
│   └── supabase-security-hardening.sql # Siết quyền anon, chống dò ID, chống nâng quyền
├── scripts/                    # File .bat khởi động (chạy từ thư mục gốc dự án)
│   ├── start_python_server.bat # Chạy CV AI Server (5055)
│   ├── start_nfc_server.bat    # Chạy NFC Bridge Server (5056)
│   ├── start_design_server.bat # Tự cài Python/thư viện + chạy Design Backend (5057)
│   ├── install_design_autostart.bat # Đăng ký tự chạy backend khi đăng nhập Windows
│   ├── start_design_server_lan.bat # Chạy Design Backend qua LAN (nhiều laptop, có token)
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
- **🎨 Design — tự động kết nối khi admin mở trang:**
  1. Trên **mỗi máy Windows có Adobe Illustrator**, copy thư mục dự án (chỉ cần `scripts\`, `backend\`) rồi chạy `scripts\start_design_server.bat`. Script **tự tìm/cài Python 3.10+ vào `.venv` và tự cài thư viện** (`flask`, `openpyxl`, `pywin32`, `fonttools`), kiểm tra Adobe Illustrator/WinRAR rồi chạy backend ở cổng 5057 — không cần quyền Admin, không cần cài tay.
  2. **Tự chạy khi bật máy:** chạy `scripts\install_design_autostart.bat` **một lần** trên mỗi máy có Adobe Illustrator. Script tạo file `.vbs` trong thư mục Startup của người dùng (không cần quyền Admin), nên backend tự khởi động ẩn mỗi lần đăng nhập Windows. Sau đó chỉ cần mở web → vào **🎨 Design** là kết nối ngay. Để tắt: xóa `DiemdanhTKT_Design_Backend.vbs` trong `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup`.
  3. Mở web **Design** (kể cả khi deploy lên GitHub Pages): trang luôn thử `http://127.0.0.1:5057` trên **chính máy đang mở** trước tiên, nên admin ở máy nào chỉ cần backend chạy ở máy đó. Không cần nhập địa chỉ hay token. Nếu backend chưa bật, trang tự thử lại mỗi 5 giây.
  4. **Giới hạn của GitHub Pages (HTTPS):** trình duyệt chặn gọi `http://127.0.0.1:5057` từ trang HTTPS nếu không có ngoại lệ; nếu bị chặn, hãy mở `index.html` trực tiếp bằng `file://` hoặc chạy web nội bộ qua `http://localhost`. Với mô hình nhiều laptop cùng dùng chung web nội bộ, chạy `scripts\start_design_server_lan.bat` trên từng laptop (tự sinh token trong `.design_token`) rồi khai báo trước khi nạp `assets/js/design.js`:
     ```html
     <script>
       window.DDTK_DESIGN_BACKENDS = [
         { name: "Laptop A", baseUrl: "http://192.168.1.20:5057", token: "token-in-o-cua-so-server" }
       ];
     </script>
     ```
     Không commit token/GitHub Pages công khai.
  - **Lưu ý HTTPS:** nếu trang web đang mở bằng HTTPS (ví dụ GitHub Pages), trình duyệt sẽ chặn gọi HTTP tới IP LAN (mixed content). Khi dùng nhiều laptop, hãy mở web qua HTTP (mở trực tiếp `index.html` hoặc chạy máy chủ nội bộ); riêng `http://127.0.0.1:5057` vẫn kết nối được từ HTTPS.
  - Nếu Windows Firewall chặn laptop khác, chạy lệnh sau trong PowerShell/CMD **với quyền Administrator** (một lần): `netsh advfirewall firewall add rule name="DiemdanhTKT Design 5057" dir=in action=allow protocol=TCP localport=5057 profile=private`.
  - Có thể đặt `DESIGN_SERVER_TOKEN`, `DESIGN_SERVER_PORT`, `DESIGN_DEVICE_NAME` trước khi chạy; thêm origin web khác vào `ALLOWED_ORIGINS` nếu cần.

Chi tiết xem trong `docs/`.
