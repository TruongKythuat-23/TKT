-- ============================================================================
-- DIEMDANHTKT - SECURITY HARDENING MIGRATION
-- Chạy sau database/supabase-schema.sql và supabase-nfc-migration.sql
-- trong Supabase Dashboard -> SQL Editor (quyền postgres).
--
-- Các lớp bảo vệ được bổ sung:
--   1. Thu hồi toàn bộ quyền truy cập bảng của role "anon".
--   2. Bật RLS cho mọi bảng public còn thiếu.
--   3. Chống dò MSSV/Họ tên: giới hạn tần suất RPC verify_student_identity.
--   4. Chặn tự nâng quyền (đổi role/mssv) bằng trigger phòng thủ nhiều lớp.
--   5. Ghi log khi role của một hồ sơ bị thay đổi.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. ROLE "ANON" KHÔNG ĐƯỢC ĐỌC/GHI BẢNG TRỰC TIẾP
-- ---------------------------------------------------------------------------
-- Ứng dụng luôn yêu cầu đăng nhập trước khi đọc dữ liệu; "anon" chỉ cần gọi
-- đúng RPC đăng ký/đăng nhập. Mặc định RLS cũng không có policy nào cho anon,
-- nhưng thu hồi quyền là lớp phòng thủ thứ hai nếu sau này ai đó thêm policy.
GRANT USAGE ON SCHEMA public TO anon;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon;

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon;

-- ---------------------------------------------------------------------------
-- 2. BẬT RLS CHO MỌI BẢNG PUBLIC CÒN THIẾU
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;

-- Xóa mọi policy đang mở cho anon (nếu có) để không còn đường đọc ẩn danh.
DO $$
DECLARE
  p record;
BEGIN
  FOR p IN
    SELECT policyname, schemaname, tablename
    FROM pg_policies
    WHERE schemaname = 'public' AND 'anon' = ANY (roles)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', p.policyname, p.schemaname, p.tablename);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 3. CHỐNG DÒ THÔNG TIN: GIỚI HẠN TẦN SUẤT XÁC MINH DANH TÍNH
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.identity_verification_attempts (
  id bigserial PRIMARY KEY,
  client_ip text NOT NULL,
  outcome text NOT NULL DEFAULT 'attempt',
  attempted_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_identity_attempts_ip_time
  ON public.identity_verification_attempts(client_ip, attempted_at DESC);

ALTER TABLE public.identity_verification_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.identity_verification_attempts FROM anon, authenticated;
REVOKE ALL ON SEQUENCE public.identity_verification_attempts_id_seq FROM anon, authenticated;

-- Tối đa 10 lần thử / 10 phút / IP. Khi vượt hạn mức, hàm trả về cùng một
-- kết quả "không tồn tại" như khi sai thông tin -> không phân biệt được
-- "sai dữ liệu" và "bị chặn", tránh lộ thông tin.
CREATE OR REPLACE FUNCTION public.verify_student_identity(p_full_name text, p_mssv text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_norm_name text;
  v_mssv text;
  v_ip text;
  v_recent integer;
  v_stu public.students%ROWTYPE;
  v_not_found jsonb := jsonb_build_object('exists', false);
BEGIN
  v_ip := left(
    trim(coalesce(
      nullif(split_part(
        coalesce(nullif(current_setting('request.headers', true), ''), '{}')::json ->> 'x-forwarded-for',
        ',', 1
      ), ''),
      'unknown'
    )),
    64
  );

  SELECT count(*) INTO v_recent
  FROM public.identity_verification_attempts
  WHERE client_ip = v_ip
    AND attempted_at > now() - interval '10 minutes';

  IF v_recent >= 10 THEN
    RETURN v_not_found;
  END IF;

  INSERT INTO public.identity_verification_attempts(client_ip, outcome)
  VALUES (v_ip, 'attempt');

  -- Dọn log cũ để bảng không phình vô hạn.
  DELETE FROM public.identity_verification_attempts
  WHERE attempted_at < now() - interval '1 day';

  v_norm_name := public.normalize_vn_text(p_full_name);
  v_mssv := left(trim(coalesce(p_mssv, '')), 32);

  IF v_norm_name = '' OR v_mssv = '' THEN
    RETURN v_not_found;
  END IF;

  SELECT * INTO v_stu
  FROM public.students
  WHERE mssv = v_mssv
    AND normalized_name = v_norm_name
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN v_not_found;
  END IF;

  RETURN jsonb_build_object(
    'exists', true,
    'canonical_name', v_stu.name,
    'mssv', v_stu.mssv,
    'lop', v_stu.lop,
    'has_auth_account', (v_stu.auth_user_id IS NOT NULL)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.verify_student_identity(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verify_student_identity(text, text) TO anon, authenticated;

-- Các hàm SECURITY DEFINER nội bộ không được lộ cho anon.
REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;

REVOKE ALL ON FUNCTION public.current_user_mssv() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_user_mssv() TO authenticated;

REVOKE ALL ON FUNCTION public.mark_password_changed() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_password_changed() TO authenticated;

REVOKE ALL ON FUNCTION public.set_single_admin(text, text) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. CHẶN TỰ NÂNG QUYỀN / ĐỔI MSSV (kể cả khi có policy sai trong tương lai)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.protect_profile_fields()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- auth.uid() NULL = thao tác từ SQL Editor / service_role -> cho phép.
  IF auth.uid() IS NOT NULL AND NOT public.is_admin() THEN
    IF NEW.role IS DISTINCT FROM OLD.role
       OR NEW.mssv IS DISTINCT FROM OLD.mssv THEN
      RAISE EXCEPTION 'Không có quyền thay đổi thông tin phân quyền.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_profile_fields ON public.profiles;
CREATE TRIGGER trg_protect_profile_fields
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_profile_fields();

-- ---------------------------------------------------------------------------
-- 5. GHI LOG KHI ROLE BỊ THAY ĐỔI (phát hiện tấn công nâng quyền)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.log_profile_role_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.role IS DISTINCT FROM OLD.role THEN
    INSERT INTO public.activity_logs(actor_user_id, actor_role, actor_mssv, action, target, details)
    VALUES (
      auth.uid(),
      coalesce((SELECT role FROM public.profiles WHERE id = auth.uid()), 'system'),
      (SELECT mssv FROM public.profiles WHERE id = auth.uid()),
      'profile_role_changed',
      NEW.id::text,
      jsonb_build_object('old_role', OLD.role, 'new_role', NEW.role)
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_log_profile_role_change ON public.profiles;
CREATE TRIGGER trg_log_profile_role_change
  AFTER UPDATE OF role ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.log_profile_role_change();

-- ---------------------------------------------------------------------------
-- 6. KIỂM TRA NHANH SAU KHI CHẠY
-- ---------------------------------------------------------------------------
-- Kỳ vọng: mọi bảng public đều rowsecurity = true; không còn policy nào cho anon.
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;

SELECT schemaname, tablename, policyname, roles
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;
