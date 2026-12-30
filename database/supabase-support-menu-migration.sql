-- ============================================================================
-- DIEMDANHTKT — TÍNH NĂNG MENU TIN NHẬN HỖ TRỢ (3 CHẤM) + ẢNH HỖ TRỢ
-- Chạy trong Supabase Dashboard -> SQL Editor sau khi đã chạy supabase-schema.sql
--
-- File này IDEMPOTENT (chạy lại bao nhiêu lần cũng được) và từng bước được
-- bọc trong DO ... EXCEPTION để một bước lỗi không làm hỏng các bước còn lại.
-- Sau khi chạy: xem 2 câu SELECT kiểm tra ở CUÔNG FILE, rồi tải lại trang (F5).
-- ============================================================================

-- 0. Kiểm tra đã chạy supabase-schema.sql cxhưa
DO $$
BEGIN
  IF to_regclass('public.support_messages') IS NULL THEN
    RAISE EXCEPTION 'Bảng public.support_messages chưa tồn tại — hãy chạy database/supabase-schema.sql trước.';
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 1. Cột mới: ghim (is_pinned) & nội dung gốc khi thu hồi (recalled_original_text)
-- ----------------------------------------------------------------------------
ALTER TABLE public.support_messages
  ADD COLUMN IF NOT EXISTS is_pinned boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS recalled_original_text text;

CREATE INDEX IF NOT EXISTS idx_support_messages_pinned
  ON public.support_messages(is_pinned) WHERE is_pinned = true;

-- ----------------------------------------------------------------------------
-- 2. Cho phép SINH VIÊN thu hồi tin nhắn của chính mình.
--    Chỉ được đổi message_text thành 'Đã thu hồi' (chính sách admin giữ nguyên).
--    LƯU Ý: trong WITH CHECK của POLICY phải dùng tên cột trực tiếp (message_text),
--    KHÔNG dùng NEW.message_text (NEW không tồn tại trong biểu thức policy -> lỗi).
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  DROP POLICY IF EXISTS "messages_student_recall_own" ON public.support_messages;
  CREATE POLICY "messages_student_recall_own" ON public.support_messages
    FOR UPDATE TO authenticated
    USING (
      mssv = public.current_user_mssv()
      AND sender = 'student'
    )
    WITH CHECK (
      mssv = public.current_user_mssv()
      AND sender = 'student'
      AND message_text = 'Đã thu hồi'
    );
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Bước 2 (quyền thu hồi của sinh viên) thất bại: %', SQLERRM;
END $$;

-- ----------------------------------------------------------------------------
-- 3. Bucket Storage riêng cho ảnh gửi trong hỗ trợ (private).
--    allowed_mime_types = NULL => chấp nhận MỌI định dạng ảnh (JPG/PNG/WEBP/GIF/
--    BMP/HEIC/HEIF/AVIF/TIFF/SVG...), giới hạn 10MB/file.
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  VALUES ('support-images', 'support-images', false, 10485760, NULL)
  ON CONFLICT (id) DO UPDATE
    SET public = false,
        file_size_limit = 10485760,
        allowed_mime_types = NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Bước 3 (tạo bucket support-images) thất bại: %', SQLERRM;
END $$;

-- 3a. Admin: quyền toàn bucket support-images
DO $$
BEGIN
  DROP POLICY IF EXISTS "storage_support_admin_all" ON storage.objects;
  CREATE POLICY "storage_support_admin_all" ON storage.objects
    FOR ALL TO authenticated
    USING (bucket_id = 'support-images' AND public.is_admin())
    WITH CHECK (bucket_id = 'support-images' AND public.is_admin());
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Bước 3a (policy admin trên bucket) thất bại: %', SQLERRM;
END $$;

-- 3b. Sinh viên: chỉ upload vào thư mục của mình (mssv/support/...)
DO $$
BEGIN
  DROP POLICY IF EXISTS "storage_support_student_insert_own" ON storage.objects;
  CREATE POLICY "storage_support_student_insert_own" ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (
      bucket_id = 'support-images'
      AND name LIKE public.current_user_mssv() || '/%'
    );
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Bước 3b (policy upload của sinh viên) thất bại: %', SQLERRM;
END $$;

-- 3c. Sinh viên: chỉ xem ảnh trong thư mục của mình
DO $$
BEGIN
  DROP POLICY IF EXISTS "storage_support_student_select_own" ON storage.objects;
  CREATE POLICY "storage_support_student_select_own" ON storage.objects
    FOR SELECT TO authenticated
    USING (
      bucket_id = 'support-images'
      AND name LIKE public.current_user_mssv() || '/%'
    );
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Bước 3c (policy xem ảnh của sinh viên) thất bại: %', SQLERRM;
END $$;

-- 3d. Admin: xem toàn bộ ảnh support-images
DO $$
BEGIN
  DROP POLICY IF EXISTS "storage_support_admin_select" ON storage.objects;
  CREATE POLICY "storage_support_admin_select" ON storage.objects
    FOR SELECT TO authenticated
    USING (bucket_id = 'support-images' AND public.is_admin());
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Bước 3d (policy xem ảnh của admin) thất bại: %', SQLERRM;
END $$;

-- ----------------------------------------------------------------------------
-- 4. Đảm bảo bảng support_messages đã tham gia Realtime
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'support_messages'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.support_messages';
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Bước 4 (realtime) thất bại: %', SQLERRM;
END $$;

-- ----------------------------------------------------------------------------
-- 5. Yêu cầu PostgREST tải lại schema cache NGAY, tránh lỗi
--    "Could not find the '...' column ... in the schema cache"
-- ----------------------------------------------------------------------------
NOTIFY pgrst, 'reload schema';

-- ----------------------------------------------------------------------------
-- 6. KIỂM TRA KẾT QUẢ — 2 câu này phải chạy KHÔNG báo lỗi cột:
-- ----------------------------------------------------------------------------
SELECT 'is_pinned' AS can_ho_tro,
       EXISTS(SELECT 1 FROM information_schema.columns
               WHERE table_schema='public' AND table_name='support_messages'
                 AND column_name='is_pinned') AS da_co
UNION ALL
SELECT 'recalled_original_text',
       EXISTS(SELECT 1 FROM information_schema.columns
               WHERE table_schema='public' AND table_name='support_messages'
                 AND column_name='recalled_original_text');

SELECT id, public, file_size_limit FROM storage.buckets WHERE id = 'support-images';

-- SAU KHI CHẠY XONG: tải lại trang (F5) là xong.
-- ============================================================================
