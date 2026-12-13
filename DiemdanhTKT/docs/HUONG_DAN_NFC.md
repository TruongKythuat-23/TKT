# HƯỚNG DẪN ĐIỂM DANH BẰNG THẺ NFC (DIEMDANHTKT)

Hệ thống hỗ trợ **3 cách quét thẻ NFC** linh hoạt:

## Cách 1: Quét trực tiếp bằng Web NFC (Khuyên dùng - không cần cài app)
1. Mở trang web điểm danh (trên **GitHub Pages HTTPS** hoặc `localhost`) bằng **Google Chrome trên điện thoại Android** có hỗ trợ NFC.
2. Đăng nhập Admin -> vào mục **Điểm danh** -> nhấn **📶 Quét NFC**.
3. Nhấn **📶 Bật Web NFC** và đưa thẻ sinh viên / thẻ NFC chạm vào mặt lưng điện thoại.

## Cách 2: Dùng App Android (`android-nfc-reader`) + NFC Bridge Server trên PC
Phù hợp khi điểm danh trên máy tính nhưng dùng điện thoại Android làm đầu đọc NFC:
1. Cài đặt thư viện Python (chỉ cần `flask` và `flask-cors`):
   ```bash
   pip install -r backend/requirements.txt
   ```
2. Chạy [start_nfc_server.bat](../scripts/start_nfc_server.bat) trên máy tính (chạy tại cổng `5056`).
3. Kết nối điện thoại Android:
   - **Qua cáp USB (ADB)**: Bật *USB Debugging*, chạy [setup_adb_reverse.bat](../scripts/setup_adb_reverse.bat), sau đó dùng URL `http://127.0.0.1:5056` trong app.
   - **Qua Wi-Fi cùng mạng**: Nhập IP máy tính vào app, ví dụ `http://192.168.1.100:5056`.
4. Mở project [android-nfc-reader](../android/android-nfc-reader) trong **Android Studio**, build & cài lên điện thoại.
5. Trên web điểm danh trên PC, nhấn **📶 Quét NFC** -> kết nối tới `http://127.0.0.1:5056`.

## Cách 3: Đầu đọc NFC/RFID USB (giả lập bàn phím)
1. Cắm đầu đọc USB NFC/RFID vào máy tính.
2. Nhấn **📶 Quét NFC** -> đặt con trỏ vào ô **Đầu đọc USB NFC/RFID hoặc Nhập thủ công**.
3. Quẹt thẻ, đầu đọc sẽ tự nhập UID + `Enter` để điểm danh.

## Gán thẻ NFC (UID) với Sinh viên & Đồng bộ Supabase
- Lần đầu quẹt thẻ chưa liên kết, giao diện sẽ hiện khung **Gán thẻ NFC này cho Sinh viên** -> nhập **MSSV** và nhấn **Gán & Điểm danh**.
- Mặc định ánh xạ được lưu trong trình duyệt (`localStorage`). Nếu muốn lưu đồng bộ trên Supabase cho nhiều thiết bị, chạy file [supabase-nfc-migration.sql](../database/supabase-nfc-migration.sql) trong **Supabase SQL Editor**.
