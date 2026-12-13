-- ============================================================================
-- DIEMDANHTKT - SUPABASE POSTGRESQL SCHEMA, RLS, STORAGE & REALTIME
-- Tương thích PostgreSQL 15+ (Supabase)
-- Chạy toàn bộ script này trong Supabase Dashboard -> SQL Editor
-- ============================================================================

-- 0. EXTENSIONS
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS unaccent;

-- 0.1. DỌN DẸP AN TOÀN SCHEMA CŨ KHÔNG TƯƠNG THÍCH (CHỈ KHI CÁC BẢNG ĐANG TRỐNG)
DO $$
DECLARE
  v_has_old_students boolean := false;
  v_students_count bigint := 0;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'students'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'students' AND column_name = 'name'
  ) THEN
    v_has_old_students := true;
    EXECUTE 'SELECT count(*) FROM public.students' INTO v_students_count;
    IF v_students_count = 0 THEN
      DROP TABLE IF EXISTS public.activity_logs CASCADE;
      DROP TABLE IF EXISTS public.support_messages CASCADE;
      DROP TABLE IF EXISTS public.certificates CASCADE;
      DROP TABLE IF EXISTS public.attendance_archives CASCADE;
      DROP TABLE IF EXISTS public.attendance_records CASCADE;
      DROP TABLE IF EXISTS public.attendance_sessions CASCADE;
      DROP TABLE IF EXISTS public.students CASCADE;
      DROP TABLE IF EXISTS public.classes CASCADE;
      DROP TABLE IF EXISTS public.profiles CASCADE;
    ELSE
      RAISE EXCEPTION 'Bảng public.students cũ đang có % dòng dữ liệu. Vui lòng sao lưu trước khi nâng cấp.', v_students_count;
    END IF;
  END IF;
END $$;

-- 1. HÀM TIỆN ÍCH CHUẨN HÓA TIẾNG VIỆT & PHÂN QUYỀN
CREATE OR REPLACE FUNCTION public.normalize_vn_text(input_text text)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = public, extensions
AS $$
BEGIN
  RETURN lower(
    regexp_replace(
      trim(
        replace(
          replace(unaccent(coalesce(input_text, '')), 'đ', 'd'),
          'Đ', 'd'
        )
      ),
      '\s+', ' ', 'g'
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

-- ============================================================================
-- 2. CÁC BẢNG CƠ SỞ DỮ LIỆU
-- ============================================================================

-- 2.1. profiles: Ánh xạ auth.users -> role ('admin' | 'student') & mssv
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'student' CHECK (role IN ('admin', 'student')),
  mssv text UNIQUE,
  full_name text NOT NULL,
  must_change_password boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_profiles_role ON public.profiles(role);
CREATE INDEX IF NOT EXISTS idx_profiles_mssv ON public.profiles(mssv);

DROP TRIGGER IF EXISTS trg_profiles_updated_at ON public.profiles;
CREATE TRIGGER trg_profiles_updated_at
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- 2.2. classes: Danh mục lớp học (102+ lớp)
CREATE TABLE IF NOT EXISTS public.classes (
  id bigserial PRIMARY KEY,
  name text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_classes_name ON public.classes(name);

-- 2.3. students: Hồ sơ sinh viên (4.324+ sinh viên)
CREATE TABLE IF NOT EXISTS public.students (
  id bigserial PRIMARY KEY,
  mssv text NOT NULL UNIQUE,
  name text NOT NULL,
  normalized_name text NOT NULL DEFAULT '',
  lop text NOT NULL DEFAULT '',
  class_id bigint REFERENCES public.classes(id) ON DELETE SET NULL,
  dob text NOT NULL DEFAULT '',
  auth_user_id uuid UNIQUE REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_students_mssv ON public.students(mssv);
CREATE INDEX IF NOT EXISTS idx_students_lop ON public.students(lop);
CREATE INDEX IF NOT EXISTS idx_students_normalized_name ON public.students(normalized_name);
CREATE INDEX IF NOT EXISTS idx_students_auth_user_id ON public.students(auth_user_id);

DROP TRIGGER IF EXISTS trg_students_updated_at ON public.students;
CREATE TRIGGER trg_students_updated_at
  BEFORE UPDATE ON public.students
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Tự động đồng bộ bảng classes khi thêm/sửa students
CREATE OR REPLACE FUNCTION public.sync_student_class()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_class_id bigint;
BEGIN
  NEW.mssv := trim(NEW.mssv);
  NEW.name := regexp_replace(trim(NEW.name), '\s+', ' ', 'g');
  NEW.normalized_name := public.normalize_vn_text(NEW.name);
  NEW.lop := trim(coalesce(NEW.lop, ''));
  NEW.dob := trim(coalesce(NEW.dob, ''));

  IF NEW.lop <> '' THEN
    INSERT INTO public.classes(name)
    VALUES (NEW.lop)
    ON CONFLICT (name) DO NOTHING;

    SELECT id INTO v_class_id FROM public.classes WHERE name = NEW.lop LIMIT 1;
    NEW.class_id := v_class_id;
  ELSE
    NEW.class_id := NULL;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_students_sync_class ON public.students;
CREATE TRIGGER trg_students_sync_class
  BEFORE INSERT OR UPDATE ON public.students
  FOR EACH ROW EXECUTE FUNCTION public.sync_student_class();

-- 2.4. attendance_sessions: Phiên điểm danh hiện tại (hoặc danh sách upload riêng)
CREATE TABLE IF NOT EXISTS public.attendance_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL DEFAULT 'Điểm danh',
  is_active boolean NOT NULL DEFAULT true,
  use_custom_list boolean NOT NULL DEFAULT false,
  custom_students jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Đảm bảo tối đa chỉ có 1 phiên đang active
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_session
  ON public.attendance_sessions(is_active)
  WHERE is_active = true;

DROP TRIGGER IF EXISTS trg_attendance_sessions_updated_at ON public.attendance_sessions;
CREATE TRIGGER trg_attendance_sessions_updated_at
  BEFORE UPDATE ON public.attendance_sessions
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- 2.5. attendance_records: Chi tiết sinh viên đã check-in trong phiên
CREATE TABLE IF NOT EXISTS public.attendance_records (
  id bigserial PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES public.attendance_sessions(id) ON DELETE CASCADE,
  mssv text NOT NULL,
  student_name text NOT NULL,
  lop text NOT NULL DEFAULT '',
  checked_date text NOT NULL,
  checked_time text NOT NULL,
  checked_full text NOT NULL,
  checked_in_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, mssv)
);

CREATE INDEX IF NOT EXISTS idx_attendance_records_session ON public.attendance_records(session_id);
CREATE INDEX IF NOT EXISTS idx_attendance_records_mssv ON public.attendance_records(mssv);

-- 2.6. attendance_archives: Các bản sao lưu trữ sau khi Reset & Lưu bản sao
CREATE TABLE IF NOT EXISTS public.attendance_archives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id text UNIQUE, -- Dùng cho migration idempotent (vd: 'arc_1733...')
  file_name text NOT NULL,
  created_date text NOT NULL,
  created_time text NOT NULL,
  created_full text NOT NULL,
  total_checked_in integer NOT NULL DEFAULT 0,
  records jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_attendance_archives_created_at ON public.attendance_archives(created_at DESC);

-- 2.7. certificates: Metadata giấy chứng nhận (ảnh thật nằm trong Supabase Storage)
CREATE TABLE IF NOT EXISTS public.certificates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mssv text NOT NULL REFERENCES public.students(mssv) ON DELETE CASCADE,
  file_name text NOT NULL,
  storage_path text NOT NULL UNIQUE,
  mime_type text NOT NULL DEFAULT 'image/jpeg',
  file_size bigint NOT NULL DEFAULT 0,
  uploaded_at_text text NOT NULL,
  legacy_key text UNIQUE, -- Dùng cho migration idempotent
  uploaded_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_certificates_mssv ON public.certificates(mssv);

-- 2.8. support_messages: Tin nhắn hỗ trợ giữa Sinh viên và Quản trị viên
CREATE TABLE IF NOT EXISTS public.support_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mssv text NOT NULL REFERENCES public.students(mssv) ON DELETE CASCADE,
  sender text NOT NULL CHECK (sender IN ('admin', 'student')),
  sender_name text NOT NULL,
  message_text text NOT NULL,
  sent_at_text text NOT NULL,
  legacy_key text UNIQUE, -- Dùng cho migration idempotent
  sender_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_support_messages_mssv_created ON public.support_messages(mssv, created_at ASC);

-- 2.9. activity_logs: Nhật ký thao tác hệ thống
CREATE TABLE IF NOT EXISTS public.activity_logs (
  id bigserial PRIMARY KEY,
  actor_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  actor_role text NOT NULL DEFAULT 'system',
  actor_mssv text,
  action text NOT NULL,
  target text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_activity_logs_created_at ON public.activity_logs(created_at DESC);

-- ============================================================================
-- 3. HÀM KIỂM TRA QUYỀN PHÍA SERVER (DÙNG TRONG RLS)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles
    WHERE id = auth.uid() AND role = 'admin'
  );
$$;

CREATE OR REPLACE FUNCTION public.current_user_mssv()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT mssv
  FROM public.profiles
  WHERE id = auth.uid()
  LIMIT 1;
$$;

-- ============================================================================
-- 4. RPC & TRIGGER XÁC THỰC AN TOÀN
-- ============================================================================

-- 4.1. Đối chiếu Họ tên + MSSV trước khi tự động tạo Supabase Auth user cho sinh viên
-- Chỉ trả về true nếu CẢ Họ tên (chuẩn hóa) VÀ MSSV khớp chính xác trong bảng students.
-- Không cho phép dò danh sách sinh viên.
CREATE OR REPLACE FUNCTION public.verify_student_identity(p_full_name text, p_mssv text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_norm_name text;
  v_mssv text;
  v_stu public.students%ROWTYPE;
BEGIN
  v_norm_name := public.normalize_vn_text(p_full_name);
  v_mssv := trim(coalesce(p_mssv, ''));

  IF v_norm_name = '' OR v_mssv = '' THEN
    RETURN jsonb_build_object('exists', false);
  END IF;

  SELECT * INTO v_stu
  FROM public.students
  WHERE mssv = v_mssv
    AND normalized_name = v_norm_name
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('exists', false);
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

REVOKE ALL ON FUNCTION public.verify_student_identity(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.verify_student_identity(text, text) TO anon, authenticated;

-- 4.2. Trigger khi tạo user mới trong auth.users -> tạo profile role='student' an toàn
-- Không bao giờ tin role từ client metadata (chống tự nâng quyền).
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_mssv text;
  v_meta_name text;
  v_stu public.students%ROWTYPE;
BEGIN
  v_mssv := trim(coalesce(NEW.raw_user_meta_data->>'mssv', ''));
  v_meta_name := regexp_replace(trim(coalesce(NEW.raw_user_meta_data->>'full_name', '')), '\s+', ' ', 'g');

  IF v_mssv <> '' THEN
    SELECT * INTO v_stu
    FROM public.students
    WHERE mssv = v_mssv
      AND normalized_name = public.normalize_vn_text(v_meta_name)
    LIMIT 1;

    IF FOUND THEN
      INSERT INTO public.profiles (id, role, mssv, full_name, must_change_password)
      VALUES (NEW.id, 'student', v_stu.mssv, v_stu.name, true)
      ON CONFLICT (id) DO NOTHING;

      UPDATE public.students
      SET auth_user_id = NEW.id
      WHERE id = v_stu.id AND auth_user_id IS NULL;

      RETURN NEW;
    END IF;
  END IF;

  -- Fallback cho tài khoản tạo từ Dashboard (mặc định luôn là 'student', admin phải cấp thủ công qua SQL)
  INSERT INTO public.profiles (id, role, mssv, full_name, must_change_password)
  VALUES (
    NEW.id,
    'student',
    NULL,
    coalesce(nullif(v_meta_name, ''), coalesce(NEW.email, 'Người dùng')),
    false
  )
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- 4.3. Đánh dấu sinh viên đã đổi mật khẩu an toàn (không cho sửa role/mssv)
CREATE OR REPLACE FUNCTION public.mark_password_changed()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.profiles
  SET must_change_password = false,
      updated_at = now()
  WHERE id = auth.uid();
END;
$$;

REVOKE ALL ON FUNCTION public.mark_password_changed() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mark_password_changed() TO authenticated;

-- 4.4. Hàm cấp quyền Admin duy nhất (CHỈ chạy từ SQL Editor với quyền postgres/service_role)
CREATE OR REPLACE FUNCTION public.set_single_admin(p_email text, p_display_name text DEFAULT 'Phan Văn Thiệt')
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_uid uuid;
BEGIN
  SELECT id INTO v_uid FROM auth.users WHERE lower(email) = lower(trim(p_email)) LIMIT 1;
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Không tìm thấy user với email: %', p_email;
  END IF;

  -- Hạ quyền mọi admin cũ (đảm bảo chỉ có 1 tài khoản admin chính)
  UPDATE public.profiles SET role = 'student' WHERE role = 'admin' AND id <> v_uid;

  INSERT INTO public.profiles (id, role, mssv, full_name, must_change_password)
  VALUES (v_uid, 'admin', NULL, p_display_name, false)
  ON CONFLICT (id) DO UPDATE
    SET role = 'admin',
        mssv = NULL,
        full_name = EXCLUDED.full_name,
        must_change_password = false,
        updated_at = now();

  RETURN 'Đã cấp quyền admin cho ' || p_email || ' (uid=' || v_uid || ')';
END;
$$;

REVOKE ALL ON FUNCTION public.set_single_admin(text, text) FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 5. BẬT ROW LEVEL SECURITY (RLS) & POLICIES
-- ============================================================================

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.classes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.students ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attendance_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attendance_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attendance_archives ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.certificates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.support_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity_logs ENABLE ROW LEVEL SECURITY;

-- 5.1. profiles
DROP POLICY IF EXISTS "profiles_select_own_or_admin" ON public.profiles;
CREATE POLICY "profiles_select_own_or_admin" ON public.profiles
  FOR SELECT TO authenticated
  USING (id = auth.uid() OR public.is_admin());

DROP POLICY IF EXISTS "profiles_admin_all" ON public.profiles;
CREATE POLICY "profiles_admin_all" ON public.profiles
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- 5.2. classes
DROP POLICY IF EXISTS "classes_select_authenticated" ON public.classes;
CREATE POLICY "classes_select_authenticated" ON public.classes
  FOR SELECT TO authenticated
  USING (
    public.is_admin()
    OR EXISTS (
      SELECT 1 FROM public.students s
      WHERE s.mssv = public.current_user_mssv() AND s.class_id = classes.id
    )
  );

DROP POLICY IF EXISTS "classes_admin_write" ON public.classes;
CREATE POLICY "classes_admin_write" ON public.classes
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- 5.3. students
DROP POLICY IF EXISTS "students_select_own_or_admin" ON public.students;
CREATE POLICY "students_select_own_or_admin" ON public.students
  FOR SELECT TO authenticated
  USING (
    public.is_admin()
    OR mssv = public.current_user_mssv()
  );

DROP POLICY IF EXISTS "students_admin_insert" ON public.students;
CREATE POLICY "students_admin_insert" ON public.students
  FOR INSERT TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "students_admin_update" ON public.students;
CREATE POLICY "students_admin_update" ON public.students
  FOR UPDATE TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "students_admin_delete" ON public.students;
CREATE POLICY "students_admin_delete" ON public.students
  FOR DELETE TO authenticated
  USING (public.is_admin());

-- 5.4. attendance_sessions
DROP POLICY IF EXISTS "sessions_admin_all" ON public.attendance_sessions;
CREATE POLICY "sessions_admin_all" ON public.attendance_sessions
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- 5.5. attendance_records
DROP POLICY IF EXISTS "records_select_own_or_admin" ON public.attendance_records;
CREATE POLICY "records_select_own_or_admin" ON public.attendance_records
  FOR SELECT TO authenticated
  USING (
    public.is_admin()
    OR mssv = public.current_user_mssv()
  );

DROP POLICY IF EXISTS "records_admin_write" ON public.attendance_records;
CREATE POLICY "records_admin_write" ON public.attendance_records
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- 5.6. attendance_archives (Chỉ Admin)
DROP POLICY IF EXISTS "archives_admin_all" ON public.attendance_archives;
CREATE POLICY "archives_admin_all" ON public.attendance_archives
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- 5.7. certificates
DROP POLICY IF EXISTS "certs_select_own_or_admin" ON public.certificates;
CREATE POLICY "certs_select_own_or_admin" ON public.certificates
  FOR SELECT TO authenticated
  USING (
    public.is_admin()
    OR mssv = public.current_user_mssv()
  );

DROP POLICY IF EXISTS "certs_admin_write" ON public.certificates;
CREATE POLICY "certs_admin_write" ON public.certificates
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- 5.8. support_messages
DROP POLICY IF EXISTS "messages_select_own_or_admin" ON public.support_messages;
CREATE POLICY "messages_select_own_or_admin" ON public.support_messages
  FOR SELECT TO authenticated
  USING (
    public.is_admin()
    OR mssv = public.current_user_mssv()
  );

DROP POLICY IF EXISTS "messages_insert_own_or_admin" ON public.support_messages;
CREATE POLICY "messages_insert_own_or_admin" ON public.support_messages
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_admin()
    OR (mssv = public.current_user_mssv() AND sender = 'student')
  );

DROP POLICY IF EXISTS "messages_admin_update_delete" ON public.support_messages;
CREATE POLICY "messages_admin_update_delete" ON public.support_messages
  FOR UPDATE TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "messages_admin_delete" ON public.support_messages;
CREATE POLICY "messages_admin_delete" ON public.support_messages
  FOR DELETE TO authenticated
  USING (public.is_admin());

-- 5.9. activity_logs
DROP POLICY IF EXISTS "logs_admin_select" ON public.activity_logs;
CREATE POLICY "logs_admin_select" ON public.activity_logs
  FOR SELECT TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS "logs_authenticated_insert" ON public.activity_logs;
CREATE POLICY "logs_authenticated_insert" ON public.activity_logs
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_admin()
    OR (actor_user_id = auth.uid() AND actor_mssv = public.current_user_mssv())
  );

-- ============================================================================
-- 6. SUPABASE STORAGE (BUCKET PRIVATE: certificates)
-- ============================================================================

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'certificates',
  'certificates',
  false, -- Private bucket: không công khai ảnh
  5242880, -- Tối đa 5MB / file
  ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
ON CONFLICT (id) DO UPDATE
  SET public = false,
      file_size_limit = 5242880,
      allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

DROP POLICY IF EXISTS "storage_certs_admin_all" ON storage.objects;
CREATE POLICY "storage_certs_admin_all" ON storage.objects
  FOR ALL TO authenticated
  USING (bucket_id = 'certificates' AND public.is_admin())
  WITH CHECK (bucket_id = 'certificates' AND public.is_admin());

DROP POLICY IF EXISTS "storage_certs_student_select_own" ON storage.objects;
CREATE POLICY "storage_certs_student_select_own" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'certificates'
    AND (storage.foldername(name))[1] = public.current_user_mssv()
  );

-- ============================================================================
-- 7. BẬT SUPABASE REALTIME & REPLICA IDENTITY
-- ============================================================================

ALTER TABLE public.students REPLICA IDENTITY FULL;
ALTER TABLE public.attendance_sessions REPLICA IDENTITY FULL;
ALTER TABLE public.attendance_records REPLICA IDENTITY FULL;
ALTER TABLE public.attendance_archives REPLICA IDENTITY FULL;
ALTER TABLE public.certificates REPLICA IDENTITY FULL;
ALTER TABLE public.support_messages REPLICA IDENTITY FULL;

DO $$
DECLARE
  t text;
  tables text[] := ARRAY[
    'students',
    'attendance_sessions',
    'attendance_records',
    'attendance_archives',
    'certificates',
    'support_messages'
  ];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
    END IF;
  END LOOP;
END $$;

-- ============================================================================
-- 8. TỰ ĐỘNG CẤP QUYỀN ADMIN NẾU TÀI KHOẢN admin@diemdanh.tkt ĐÃ TỒN TẠI
-- ============================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM auth.users WHERE lower(email) = 'admin@diemdanh.tkt') THEN
    PERFORM public.set_single_admin('admin@diemdanh.tkt', 'Phan Văn Thiệt');
  END IF;
END $$;
