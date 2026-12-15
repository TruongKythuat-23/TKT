-- =============================================================================
-- DIEMDANHTKT - QR ATTENDANCE SESSION MIGRATION
-- Chạy file này trong Supabase Dashboard -> SQL Editor.
--
-- Luồng hoạt động:
--   1. Quản trị viên mở menu Điểm danh -> "Mã QR": hệ thống tạo 1 phiên QR
--      với mã token ngẫu nhiên, chỉ có hiệu lực 2 phút (tự làm mới).
--   2. Sinh viên quét mã QR -> mở trang qr-checkin.html -> nhập Họ và tên,
--      MSSV, Lớp -> gửi xác nhận. Dữ liệu đi qua RPC (không đọc/ghi bảng trực tiếp).
--   3. Quản trị viên xem danh sách đã quét và bấm "Khóa và xác nhận" để ghi
--      điểm danh cho những người đã quét.
--
-- Bảo mật: bảng bật RLS, chỉ quản trị viên đọc/ghi trực tiếp. Người quét QR
-- (chưa đăng nhập) chỉ dùng được 2 RPC giới hạn: qr_checkin_info & qr_checkin_submit.
-- =============================================================================

-- 1. BẢNG PHIÊN QR VÀ LƯỢT QUÉT ------------------------------------------------

CREATE TABLE IF NOT EXISTS public.qr_attendance_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token text NOT NULL UNIQUE,
  title text NOT NULL DEFAULT 'Điểm danh QR',
  expires_at timestamptz NOT NULL,
  is_locked boolean NOT NULL DEFAULT false,
  confirmed_at timestamptz,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_qr_attendance_sessions_token
  ON public.qr_attendance_sessions(token);
CREATE INDEX IF NOT EXISTS idx_qr_attendance_sessions_created_at
  ON public.qr_attendance_sessions(created_at DESC);

CREATE TABLE IF NOT EXISTS public.qr_attendance_submissions (
  id bigserial PRIMARY KEY,
  qr_session_id uuid NOT NULL REFERENCES public.qr_attendance_sessions(id) ON DELETE CASCADE,
  mssv text NOT NULL,
  full_name text NOT NULL,
  lop text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected')),
  submitted_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  UNIQUE (qr_session_id, mssv)
);

CREATE INDEX IF NOT EXISTS idx_qr_attendance_submissions_session
  ON public.qr_attendance_submissions(qr_session_id, submitted_at ASC);

-- 2. ROW LEVEL SECURITY: CHỈ QUẢN TRỊ VIÊN TRUY CẬP TRỰC TIẾP -------------------

ALTER TABLE public.qr_attendance_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qr_attendance_submissions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "qr_sessions_admin_all" ON public.qr_attendance_sessions;
CREATE POLICY "qr_sessions_admin_all" ON public.qr_attendance_sessions
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "qr_submissions_admin_all" ON public.qr_attendance_submissions;
CREATE POLICY "qr_submissions_admin_all" ON public.qr_attendance_submissions
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- Cấp quyền bảng cho tài khoản đã đăng nhập (RLS ở trên vẫn giới hạn chỉ admin).
-- Cần thiết vì script hardening có thể đã thay đổi default privileges của schema.
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.qr_attendance_sessions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.qr_attendance_submissions TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.qr_attendance_submissions_id_seq TO authenticated;

-- 3. RPC CÔNG KHAI CHO NGƯỜI QUÉT QR (KHÔNG CẦN ĐĂNG NHẬP) ----------------------

-- 3.1. Kiểm tra mã token còn hiệu lực hay không (trang quét QR gọi khi mở).
CREATE OR REPLACE FUNCTION public.qr_checkin_info(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sess public.qr_attendance_sessions%ROWTYPE;
BEGIN
  SELECT * INTO v_sess
  FROM public.qr_attendance_sessions
  WHERE token = trim(coalesce(p_token, ''))
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid');
  END IF;
  IF v_sess.is_locked THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'locked');
  END IF;
  IF v_sess.expires_at <= now() THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'expired');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'title', v_sess.title,
    'expires_at', v_sess.expires_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.qr_checkin_info(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qr_checkin_info(text) TO anon, authenticated;

-- 3.2. Gửi thông tin điểm danh. Chỉ nhận khi mã QR còn hạn và chưa bị khóa.
CREATE OR REPLACE FUNCTION public.qr_checkin_submit(
  p_token text,
  p_full_name text,
  p_mssv text,
  p_lop text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sess public.qr_attendance_sessions%ROWTYPE;
  v_name text;
  v_mssv text;
  v_lop text;
  v_student public.students%ROWTYPE;
  v_matched boolean := false;
BEGIN
  SELECT * INTO v_sess
  FROM public.qr_attendance_sessions
  WHERE token = trim(coalesce(p_token, ''))
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid');
  END IF;
  IF v_sess.is_locked THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'locked');
  END IF;
  IF v_sess.expires_at <= now() THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'expired');
  END IF;

  v_name := regexp_replace(trim(coalesce(p_full_name, '')), '\s+', ' ', 'g');
  v_mssv := trim(coalesce(p_mssv, ''));
  v_lop := regexp_replace(trim(coalesce(p_lop, '')), '\s+', ' ', 'g');

  IF v_name = '' OR v_mssv = '' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'missing');
  END IF;
  IF length(v_mssv) > 32 OR length(v_name) > 150 OR length(v_lop) > 80 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'too_long');
  END IF;

  -- Chặn spam: tối đa 300 lượt quét cho mỗi phiên QR.
  IF (SELECT count(*) FROM public.qr_attendance_submissions WHERE qr_session_id = v_sess.id) >= 300 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'full');
  END IF;

  INSERT INTO public.qr_attendance_submissions (qr_session_id, mssv, full_name, lop, status, submitted_at)
  VALUES (v_sess.id, v_mssv, v_name, v_lop, 'pending', now())
  ON CONFLICT (qr_session_id, mssv) DO UPDATE
    SET full_name = EXCLUDED.full_name,
        lop = EXCLUDED.lop,
        submitted_at = now()
    WHERE public.qr_attendance_submissions.status = 'pending';

  -- Trả kèm hồ sơ chuẩn (nếu MSSV có trong bảng students) để trang quét hiển thị.
  SELECT * INTO v_student FROM public.students WHERE mssv = v_mssv LIMIT 1;
  v_matched := FOUND;

  RETURN jsonb_build_object(
    'ok', true,
    'matched', v_matched,
    'canonical_name', CASE WHEN v_matched THEN v_student.name ELSE v_name END,
    'canonical_lop', CASE WHEN v_matched THEN v_student.lop ELSE v_lop END,
    'expires_at', v_sess.expires_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.qr_checkin_submit(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qr_checkin_submit(text, text, text, text) TO anon, authenticated;

-- 4. RPC KHÓA & XÁC NHẬN (CHỈ QUẢN TRỊ VIÊN) -----------------------------------

CREATE OR REPLACE FUNCTION public.qr_confirm_session(
  p_qr_session_id uuid,
  p_date text,
  p_time text,
  p_full text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sess public.qr_attendance_sessions%ROWTYPE;
  v_attendance_session uuid;
  v_count integer := 0;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Chỉ quản trị viên mới được xác nhận điểm danh QR.';
  END IF;

  SELECT * INTO v_sess
  FROM public.qr_attendance_sessions
  WHERE id = p_qr_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;
  IF v_sess.is_locked THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'locked');
  END IF;

  SELECT id INTO v_attendance_session
  FROM public.attendance_sessions
  WHERE is_active = true
  LIMIT 1;

  IF v_attendance_session IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'no_session');
  END IF;

  WITH pending AS (
    SELECT s.mssv,
           coalesce(nullif(st.name, ''), s.full_name) AS student_name,
           coalesce(nullif(st.lop, ''), s.lop, '') AS lop
    FROM public.qr_attendance_submissions s
    LEFT JOIN public.students st ON st.mssv = s.mssv
    WHERE s.qr_session_id = p_qr_session_id
      AND s.status = 'pending'
  ), inserted AS (
    INSERT INTO public.attendance_records
      (session_id, mssv, student_name, lop, checked_date, checked_time, checked_full)
    SELECT v_attendance_session, p.mssv, p.student_name, p.lop,
           coalesce(nullif(p_date, ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY')),
           coalesce(nullif(p_time, ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'HH24:MI')),
           coalesce(nullif(p_full, ''), to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY HH24:MI'))
    FROM pending p
    ON CONFLICT (session_id, mssv) DO UPDATE
      SET student_name = EXCLUDED.student_name,
          lop = EXCLUDED.lop,
          checked_date = EXCLUDED.checked_date,
          checked_time = EXCLUDED.checked_time,
          checked_full = EXCLUDED.checked_full
    RETURNING 1
  )
  SELECT count(*) INTO v_count FROM inserted;

  UPDATE public.qr_attendance_submissions
  SET status = 'confirmed', confirmed_at = now()
  WHERE qr_session_id = p_qr_session_id AND status = 'pending';

  UPDATE public.qr_attendance_sessions
  SET is_locked = true, confirmed_at = now()
  WHERE id = p_qr_session_id;

  RETURN jsonb_build_object('ok', true, 'confirmed', v_count);
END;
$$;

REVOKE ALL ON FUNCTION public.qr_confirm_session(uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.qr_confirm_session(uuid, text, text, text) TO authenticated;

-- 5. DỌN DẸP DỮ LIỆU QR CŨ (TÙY CHỌN) ------------------------------------------
-- Có thể chạy định kỳ để xóa phiên QR cũ hơn 7 ngày:
--   DELETE FROM public.qr_attendance_sessions WHERE created_at < now() - interval '7 days';
