# Bảo mật DiemdanhTKT

Tài liệu này mô tả các lớp bảo mật đã được cài đặt và những việc cần làm khi
triển khai. Mục tiêu: chặn truy cập trái phép, chống đánh cắp thông tin và
chống dò MSSV/ID của người khác.

## 1. Các lớp bảo mật đã cài đặt

### 1.1. Database (Supabase / PostgreSQL)

- **RLS bật trên toàn bộ bảng**. Sinh viên chỉ đọc được hồ sơ, điểm danh, giấy
  chứng nhận và tin nhắn của chính mình (`mssv = current_user_mssv()`).
  Quản trị viên có quyền riêng qua `is_admin()`.
- **Role `anon` bị thu hồi toàn bộ quyền bảng/sequence**; không còn policy nào
  cho `anon` (`database/supabase-security-hardening.sql`).
- **Chống dò ID**: RPC `verify_student_identity` chỉ trả kết quả khi khớp
  **chính xác cả Họ tên (đã chuẩn hóa) và MSSV**, đồng thời giới hạn
  **10 lần / 10 phút / IP**; vượt hạn mức sẽ trả về cùng một kết quả như khi
  sai thông tin nên không phân biệt được.
- **Chống tự nâng quyền**: trigger `protect_profile_fields` chặn đổi
  `role`/`mssv`; trigger `handle_new_user` không bao giờ tin role từ client;
  chỉ có duy nhất một tài khoản admin (`set_single_admin`, đã thu hồi khỏi
  anon/authenticated).
- **Ghi log thay đổi role** vào `activity_logs`.
- **Storage bucket private**, giới hạn 5 MB và MIME type ảnh; sinh viên chỉ
  đọc file trong thư mục mang MSSV của mình.
- **Khôi phục mật khẩu do admin thực hiện** qua RPC `admin_reset_student_password`:
  chỉ admin gọi được, đặt mật khẩu về MSSV, bắt buộc đổi lại và thu hồi phiên cũ.
- **Điểm danh bằng Mã QR** (`database/supabase-qr-attendance.sql`): bảng
  `qr_attendance_sessions`/`qr_attendance_submissions` bật RLS, chỉ admin đọc/ghi
  trực tiếp. Người quét QR (chưa đăng nhập) chỉ gọi được 2 RPC giới hạn
  `qr_checkin_info` và `qr_checkin_submit`; token ngẫu nhiên 128-bit, chỉ sống
  2 phút, tối đa 300 lượt/phiên. Việc ghi điểm danh chính thức chỉ xảy ra khi
  admin gọi `qr_confirm_session` (kiểm tra `is_admin()` phía server).

### 1.2. Web frontend

- Chỉ dùng **Publishable/anon key**, không bao giờ dùng `service_role` hay
  `sb_secret_...` (code chặn key bắt đầu bằng `sb_secret_`).
- **Không còn email/alias admin** nhúng trong mã nguồn công khai. Quản trị
  viên đăng nhập bằng cách nhập trực tiếp email của mình.
- **CSP meta** trong `index.html` giới hạn nơi script được tải và nơi dữ liệu
  được gửi tới (chỉ Supabase + bridge nội bộ + CDN).
- **Khóa tạm khi đăng nhập sai nhiều lần** (lớp hỗ trợ phía client).
- **Chính sách mật khẩu mới**: tối thiểu 8 ký tự (chữ, số và ký hiệu đều được).
- **Đã gỡ danh sách 4.324 sinh viên** (họ tên, MSSV, ngày sinh) khỏi
  `assets/js/students_data.js`. Dữ liệu gốc vẫn nằm trong `DiemdanhTKT.zip`;
  nhập lại qua Excel ở trang Quản trị. **Không deploy file dữ liệu cá nhân.**

### 1.3. Server Python nội bộ (Flask)

`backend/nfc_bridge_server.py` (5056), `backend/batch_upload_server.py` (5055)
và `backend/design_server.py` (5057):

- Mặc định chỉ bind `127.0.0.1` (không lộ ra LAN). Chỉ mở LAN khi thật sự cần
  bằng `SERVER_HOST=0.0.0.0` **và** đặt token. Với Design, dùng
  `scripts\start_design_server_lan.bat` để tự sinh/lưu token vào
  `.design_token` (đã nằm trong `.gitignore`) và in token ra cửa sổ server.
- **CORS giới hạn** cho localhost, host LAN nội bộ (IP private, tên máy không
  dấu chấm, `*.local`), GitHub Pages và `null` (có thể ghi đè bằng
  `ALLOWED_ORIGINS`).
- **Token chia sẻ** `X-Bridge-Token` cho client không phải loopback
  (`NFC_BRIDGE_TOKEN`, `CV_SERVER_TOKEN`, `DESIGN_SERVER_TOKEN`).
- **Design tự động kết nối:** khi mở tab Design, trang tự dò backend cùng máy
  (`127.0.0.1:5057`) và các thiết bị/token đã lưu trước đó trong `localStorage`
  (hoặc khai báo qua `window.DDTK_DESIGN_BACKENDS`); token chỉ gửi qua header
  `X-Bridge-Token` tới đúng backend. Không đưa `.design_token` lên Git hay chia
  sẻ token ra ngoài mạng nội bộ.
- **Rate limit theo IP**, giới hạn kích thước body, kiểm tra định dạng UID/NDEF,
  xác thực chữ ký ảnh (JPEG/PNG/GIF/WEBP), giới hạn danh sách sinh viên.
- **Không trả chi tiết lỗi nội bộ** ra ngoài (chỉ log phía server).
- Header bảo mật: `X-Content-Type-Options`, `X-Frame-Options: DENY`,
  `Referrer-Policy`, `Permissions-Policy`, `Cache-Control: no-store`.

### 1.4. App Android NFC

- **Cleartext HTTP bị chặn mặc định**; chỉ cho phép tới `localhost`,
  `127.0.0.1`, `10.0.2.2` (adb reverse/emulator). Dùng Wi-Fi LAN thì phải
  thêm IP máy chủ vào `network_security_config.xml` một cách có chủ đích.
- `allowBackup="false"` (không cho trích xuất dữ liệu app qua backup).
- Gửi kèm `X-Bridge-Token` nếu được cấu hình khi build.
- Chỉ chấp nhận URL `http://` hoặc `https://`.

## 2. Cấu hình token (khuyến nghị khi dùng Wi-Fi/LAN)

Tạo token ngẫu nhiên mạnh, ví dụ bằng PowerShell:

```powershell
[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
```

Đặt biến môi trường trước khi chạy server:

```bat
set NFC_BRIDGE_TOKEN=<token>
set CV_SERVER_TOKEN=<token>
```

Build app Android kèm token:

```bat
gradlew assembleDebug -PnfcBridgeToken=<token>
```

Nếu không đặt token, server chỉ phục vụ request từ chính máy (loopback).

## 3. Checklist khi triển khai

### Supabase Dashboard -> Authentication

- [ ] Bật **Leaked password protection**.
- [ ] Đặt **Minimum password length** = 8 (hoặc cao hơn).
- [ ] Bật **CAPTCHA** (hCaptcha/Turnstile) nếu có thể.
- [ ] Kiểm tra **Rate limits** cho đăng nhập/đăng ký.
- [ ] Tắt các provider không dùng; giữ duy nhất Email.
- [ ] Cân nhắc bật **Confirm email** (khi đó cần cấu hình gửi mail).
- [ ] Không công khai `service_role` key ở bất kỳ đâu.

### Database

- [ ] Chạy `database/supabase-schema.sql`.
- [ ] Chạy `database/supabase-nfc-migration.sql`.
- [ ] Chạy `database/supabase-security-hardening.sql`.
- [ ] Chạy `database/supabase-qr-attendance.sql` nếu dùng điểm danh bằng Mã QR (chạy sau hardening).
- [ ] Chạy `database/supabase-admin-reset-password.sql` (chức năng admin khôi phục mật khẩu).
- [ ] Kiểm tra kết quả cuối file: mọi bảng `rowsecurity = true`, không còn
      policy cho `anon`.

### Triển khai web

- [ ] Chỉ deploy qua HTTPS (GitHub Pages mặc định HTTPS).
- [ ] Không đưa `students_data.js` chứa dữ liệu cá nhân lên repo công khai.
- [ ] Không commit `.env`, token, khóa bí mật.
- [ ] Nếu đổi `SUPABASE_URL` sang tên miền khác, cập nhật `connect-src` trong
      CSP của `index.html`.

### Android

- [ ] Build release và ký bằng keystore riêng (không dùng debug key).
- [ ] Chỉ thêm IP LAN vào `network_security_config.xml` khi thật sự cần.

## 4. Nếu nghi ngờ bị xâm nhập

1. Đổi mật khẩu admin và mật khẩu sinh viên bị ảnh hưởng.
2. Vào Supabase -> Settings -> API, **rotate anon key** và cập nhật
   `supabase-config.js`.
3. Kiểm tra `activity_logs`, `identity_verification_attempts` và Auth logs.
4. Rà soát `profiles.role` xem có tài khoản lạ được nâng quyền không.
5. Thu hồi token bridge và tạo token mới.
