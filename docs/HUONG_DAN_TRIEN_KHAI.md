# HƯỚNG DẪN TRIỂN KHAI & BÀN GIAO DIEMDANHTKT (SUPABASE REALTIME)

## 1. Cấu trúc tệp dự án
- [index.html](../index.html): Entry duy nhất của web (nằm ở thư mục gốc để tương thích GitHub Pages `/root`). File `diem_danh.html` trùng 100% với `index.html` đã được loại bỏ.
- [qr-checkin.html](../qr-checkin.html): Trang công khai mở khi sinh viên quét mã QR phiên điểm danh (nhập Họ và tên, MSSV, Lớp).
- [assets/css/diem_danh.css](../assets/css/diem_danh.css): Giao diện Excel (giữ nguyên màu sắc, font, responsive).
- [assets/img/hutech-tkt-logo.jpg](../assets/img/hutech-tkt-logo.jpg): Logo Trường Kỹ thuật HUTECH.
- [assets/js/students_data.js](../assets/js/students_data.js): ĐÃ GỠ dữ liệu 4.324 sinh viên (họ tên/MSSV/ngày sinh) để tránh lộ thông tin cá nhân trên web công khai; nhập danh sách qua Excel ở trang Quản trị.
- [assets/js/supabase-config.js](../assets/js/supabase-config.js): Cấu hình `SUPABASE_URL`, `SUPABASE_ANON_KEY` (không chứa `service_role` key, email admin hay mật khẩu).
- [assets/js/supabase-service.js](../assets/js/supabase-service.js): Lớp dịch vụ Supabase Auth, phân trang dữ liệu (>1.000 dòng), Storage private + Signed URL, Realtime đồng bộ & tự động tải lại khi kết nối lại.
- [assets/js/migration.js](../assets/js/migration.js): Công cụ sao lưu 6 nhóm `localStorage` và chuyển dữ liệu idempotent lên Supabase.
- [assets/js/ocr-upload.js](../assets/js/ocr-upload.js), [qr-attendance.js](../assets/js/qr-attendance.js), [qr-session.js](../assets/js/qr-session.js), [qr-checkin.js](../assets/js/qr-checkin.js), [nfc-attendance.js](../assets/js/nfc-attendance.js): Upload chứng nhận OCR, điểm danh QR (quét thẻ), tạo mã QR phiên điểm danh, form quét QR trên điện thoại và NFC.
- [database/supabase-schema.sql](../database/supabase-schema.sql): Toàn bộ SQL tạo bảng, khóa ngoại, index, trigger, RPC, RLS policies, Storage bucket & policies, và Realtime. [supabase-nfc-migration.sql](../database/supabase-nfc-migration.sql): SQL gán thẻ NFC. [supabase-qr-attendance.sql](../database/supabase-qr-attendance.sql): SQL cho phiên điểm danh bằng mã QR.
- `backend/`: Server Python CV AI (`batch_upload_server.py`, `batch_algorithms.py`, cổng 5055) và NFC Bridge (`nfc_bridge_server.py`, cổng 5056), kèm `requirements.txt`.
- `scripts/`: File `.bat` khởi động server (`start_python_server.bat`, `start_nfc_server.bat`) và `setup_adb_reverse.bat`.
- `docs/`: Tài liệu hướng dẫn (file này, `HUONG_DAN_NFC.md` và `SECURITY.md`).
- `android/android-nfc-reader/`: App Android đọc thẻ NFC.

---

## 2. Thiết lập Cơ sở dữ liệu, RLS & Storage trên Supabase
1. Tạo project mới trên [Supabase](https://supabase.com).
2. Vào **SQL Editor** -> dán toàn bộ nội dung file [supabase-schema.sql](../database/supabase-schema.sql) và nhấn **Run**.
   - Sau đó chạy tiếp [supabase-security-hardening.sql](../database/supabase-security-hardening.sql) để thu hồi quyền `anon`, chống dò MSSV và chống tự nâng quyền.
   - Nếu dùng điểm danh bằng **Mã QR** (trang `qr-checkin.html`), chạy thêm [supabase-qr-attendance.sql](../database/supabase-qr-attendance.sql). Lưu ý: chạy file QR này **sau** file hardening để RPC công khai của trang quét QR còn quyền `anon`; nếu chạy lại hardening sau đó, hãy chạy lại file QR.
3. Script sẽ tự động tạo:
   - 9 bảng: `profiles`, `classes`, `students`, `attendance_sessions`, `attendance_records`, `attendance_archives`, `certificates`, `support_messages`, `activity_logs`.
   - RLS bật trên toàn bộ 9 bảng.
   - Bucket Storage `certificates` ở chế độ **Private** (`public = false`, tối đa 5MB/ảnh, chỉ cho phép `image/jpeg`, `image/png`, `image/webp`, `image/gif`).
   - Bật **Supabase Realtime** (`REPLICA IDENTITY FULL` + `supabase_realtime` publication).
4. Vào **Authentication -> Providers -> Email**:
   - Tắt **Confirm email** (để sinh viên dùng tài khoản nội bộ `<mssv>@student.diemdanh.tkt` có thể đăng nhập ngay lần đầu mà không cần xác nhận hộp thư).

---

## 3. Hướng dẫn tạo tài khoản Quản trị viên duy nhất
1. Vào **Supabase Dashboard -> Authentication -> Users -> Add user -> Create new user**.
2. Nhập email quản trị của bạn (email đã tạo trong Supabase Auth) và đặt mật khẩu mạnh -> tích chọn **Auto Confirm User**. Email quản trị không còn được nhúng trong mã nguồn; khi đăng nhập, gõ trực tiếp email đó vào ô "Họ và tên".
3. Mở **SQL Editor** và chạy lệnh sau để cấp quyền admin duy nhất phía server:
   ```sql
   SELECT public.set_single_admin('email-quan-tri-cua-ban@example.com', 'Tên hiển thị');
   ```
4. Không ai có thể tự nâng quyền qua frontend vì `profiles.role` bị khóa bởi RLS và trigger `handle_new_user()` luôn gán `role = 'student'`.

---

## 4. Hướng dẫn tạo tài khoản Sinh viên & Đánh giá bảo mật
- **Cơ chế hoạt động**:
  - Quản trị viên nhập danh sách sinh viên (4.324 hồ sơ qua Migration hoặc Excel/CSV).
  - Sinh viên vẫn đăng nhập trên giao diện cũ (**Họ và tên** + **Mật khẩu (MSSV)**).
  - Hệ thống ánh xạ MSSV thành email nội bộ `<mssv>@student.diemdanh.tkt`.
  - Lần đầu sinh viên đăng nhập, hệ thống gọi RPC `verify_student_identity(p_full_name, p_mssv)` để đối chiếu chính xác cả Họ tên và MSSV trong bảng `students`, sau đó tự động tạo tài khoản Supabase Auth và gắn `students.auth_user_id = auth.uid()`.
- **Đánh giá rủi ro & Khuyến nghị bảo mật**:
  - **Rủi ro**: MSSV thường có thể bị bạn bè cùng lớp biết hoặc đoán được. Nếu giữ MSSV làm mật khẩu lâu dài, người khác biết cả Họ tên + MSSV có thể đăng nhập xem giấy chứng nhận hoặc nhắn tin hỗ trợ.
  - **Biện pháp đã tích hợp**:
    1. Bảng `profiles` có cờ `must_change_password = true` cho tài khoản sinh viên mới kích hoạt.
    2. Nút **🔑 Đổi mật khẩu** trên thanh công cụ cho phép sinh viên đặt mật khẩu riêng (>= 8 ký tự, có chữ và số) qua `supabase.auth.updateUser()`.
    3. RLS đảm bảo mỗi sinh viên chỉ đọc được dữ liệu của chính `mssv` của mình (`public.current_user_mssv()`), không thể truy cập danh sách hay chứng nhận của sinh viên khác.

---

## 5. Hướng dẫn sử dụng Công cụ Migration
1. Cập nhật `SUPABASE_URL` và `SUPABASE_ANON_KEY` trong [supabase-config.js](../assets/js/supabase-config.js).
2. Đăng nhập bằng tài khoản **Quản trị viên**.
3. Vào tab **👥 Tạo tài khoản lưu trữ** -> nhấn **🔄 Sao lưu & Migration dữ liệu cũ**.
4. Nhấn **⬇ 1. Tải file sao lưu localStorage (.json)** để lưu dự phòng 6 nhóm dữ liệu cũ về máy.
5. Nhấn **🚀 2. Chạy Migration lên Supabase**:
   - Nhập 4.324 sinh viên theo từng batch 500 dòng, tự lọc MSSV trùng và **không ghi đè** sinh viên đã có trên Supabase.
   - Chuyển danh sách điểm danh, dữ liệu check-in, lịch sử bản sao (`ARCHIVES`), ảnh giấy chứng nhận (giải mã Data URL -> upload lên Storage private), và tin nhắn hỗ trợ (`CHATS`).
   - Có thể chạy lại nhiều lần an toàn (idempotent nhờ `legacy_id` / `legacy_key`), không tự xóa `localStorage` cũ.

---

## 6. Hướng dẫn triển khai lên GitHub Pages
1. Tất cả đường dẫn script/CSS trong [index.html](../index.html) đều dùng đường dẫn tương đối (`assets/css/diem_danh.css`, `assets/js/supabase-config.js`, ...), tương thích hoàn toàn với đường dẫn triển khai (`https://Truongkythuat/TKT/` hoặc GitHub Pages `https://truongkythuat.github.io/TKT/`).
2. Vào **Supabase Dashboard -> Authentication -> URL Configuration**:
   - Thêm `https://Truongkythuat/TKT/` (và `https://truongkythuat.github.io/TKT/` nếu dùng GitHub Pages) vào **Site URL** và **Redirect URLs**.
3. Push toàn bộ file lên nhánh `main` của repository `TKT` và bật **Settings -> Pages -> Deploy from branch (`main` / `/root`)**.

---

## 7. Hướng dẫn Sao lưu & Phục hồi
- **Sao lưu dữ liệu cũ trước migration**: Dùng nút tải JSON trong modal Migration (`diemdanh_localStorage_backup_*.json`).
- **Sao lưu định kỳ trên Supabase**:
  - Bật **Automated Backups** trong Supabase Dashboard (hoặc dùng `pg_dump` với connection string Postgres cho toàn bộ schema `public`).
  - Xuất CSV từng phiên điểm danh trong tab **💾 Lưu trữ**.
- **Phục hồi**: Khôi phục snapshot từ Supabase Dashboard hoặc import lại file JSON backup qua `assets/js/migration.js`.

---

## 8. Báo cáo kiểm thử
- **Đã kiểm tra trực tiếp trên mã nguồn cục bộ**:
  - `assets/js/students_data.js`: đã được gỡ dữ liệu cá nhân (trước đây chứa 4.324 hồ sơ) để tránh lộ họ tên/MSSV/ngày sinh khi deploy công khai.
  - Kiểm tra không còn mật khẩu admin hardcode (`bchdoanhoiTKT`) hay `localStorage` làm kho dữ liệu chính trong `index.html`.
  - Kiểm tra `index.html` là entry duy nhất, tất cả đường dẫn script tương đối tương thích GitHub Pages.
- **Checklist 16 kịch bản kiểm thử thực tế trên Supabase** (cần thực hiện sau khi điền `SUPABASE_URL` & `SUPABASE_ANON_KEY` thật):
  1. Đăng nhập Admin qua Supabase Auth.
  2. Đăng nhập Sinh viên bằng Họ tên + MSSV (lần đầu tự kích hoạt + các lần sau) & đổi mật khẩu.
  3. Thêm sinh viên mới (1 người và qua Excel/CSV).
  4. Sửa thông tin sinh viên.
  5. Xóa 1 / nhiều / tất cả sinh viên.
  6. Điểm danh check-in MSSV & reset lưu bản sao.
  7. Kiểm tra lịch sử lưu trữ & tải CSV.
  8. Upload giấy chứng nhận lên Storage private.
  9. Xem & tải giấy chứng nhận trên thiết bị khác (kiểm tra Signed URL).
  10. Gửi & nhận tin nhắn hỗ trợ giữa Admin và Sinh viên.
  11. Kiểm tra Realtime đồng bộ tức thời giữa 2 trình duyệt/thiết bị.
  12. Kiểm tra mất kết nối mạng (badge chuyển `🔴 Mất kết nối`).
  13. Kiểm tra kết nối lại (badge chuyển `🟢 Realtime` và tự gọi `syncAllData()`).
  14. Kiểm tra RLS: Sinh viên A không thể query `students`, `certificates`, `support_messages` của Sinh viên B.
  15. Chạy lại Migration 2 lần liên tiếp để xác nhận không tạo bản ghi trùng.
  16. Kiểm tra tài khoản sinh viên không thể gọi API ghi/xóa bảng `students`, `attendance_archives`, hoặc tự nâng `role = 'admin'`.
