-- ============================================================================
-- DIEMDANHTKT - ADMIN RESET STUDENT PASSWORD
-- Chạy trong Supabase Dashboard -> SQL Editor (quyền postgres) SAU khi đã chạy
-- database/supabase-schema.sql và database/supabase-security-hardening.sql.
--
-- Mục đích: admin đặt lại mật khẩu của một tài khoản sinh viên về đúng MSSV
-- (mật khẩu gốc). Chỉ admin đang đăng nhập mới gọi được; anon bị chặn.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.admin_reset_student_password(p_mssv text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, auth
AS $$
DECLARE
  v_mssv text := trim(coalesce(p_mssv, ''));
  v_uid uuid;
  v_name text;
BEGIN
  -- Chỉ admin đã đăng nhập mới được dùng (không tin tham số từ client).
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Không có quyền thực hiện.';
  END IF;

  IF v_mssv = '' THEN
    RAISE EXCEPTION 'MSSV không hợp lệ.';
  END IF;

  SELECT s.auth_user_id, s.name
  INTO v_uid, v_name
  FROM public.students s
  WHERE s.mssv = v_mssv
  LIMIT 1;

  IF v_uid IS NULL THEN
    RETURN jsonb_build_object(
      'ok', false,
      'reason', 'Tài khoản chưa có hồ sơ đăng nhập Supabase Auth.'
    );
  END IF;

  -- Mật khẩu gốc = MSSV. Dùng bcrypt tương thích với Supabase Auth.
  UPDATE auth.users
  SET encrypted_password = crypt(v_mssv, gen_salt('bf', 10)),
      updated_at = now()
  WHERE id = v_uid;

  -- Bắt buộc đổi mật khẩu sau khi đăng nhập lại.
  UPDATE public.profiles
  SET must_change_password = true
  WHERE id = v_uid;

  -- Thu hồi phiên đăng nhập cũ để mật khẩu mới có hiệu lực ngay.
  -- auth.sessions.user_id là uuid; auth.refresh_tokens.user_id là varchar
  -- ở nhiều phiên bản Supabase nên phải ép kiểu.
  BEGIN
    DELETE FROM auth.sessions WHERE user_id::text = v_uid::text;
  EXCEPTION WHEN undefined_table OR undefined_column THEN NULL;
  END;

  BEGIN
    DELETE FROM auth.refresh_tokens WHERE user_id::text = v_uid::text;
  EXCEPTION WHEN undefined_table OR undefined_column THEN NULL;
  END;

  INSERT INTO public.activity_logs(actor_user_id, actor_role, actor_mssv, action, target, details)
  VALUES (
    auth.uid(),
    'admin',
    v_mssv,
    'admin_reset_password',
    v_mssv,
    jsonb_build_object('student_name', v_name)
  );

  RETURN jsonb_build_object('ok', true, 'mssv', v_mssv);
END;
$$;

GRANT USAGE ON SCHEMA public TO authenticated;
REVOKE ALL ON FUNCTION public.admin_reset_student_password(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_reset_student_password(text) TO authenticated;
