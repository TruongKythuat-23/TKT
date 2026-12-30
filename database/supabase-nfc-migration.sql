-- =============================================================================
-- DIEMDANHTKT - NFC CARDS MIGRATION (OPTIONAL SUPABASE SYNC)
-- Chạy file này trong Supabase SQL Editor để lưu ánh xạ UID thẻ NFC <-> MSSV
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.nfc_cards (
  id BIGSERIAL PRIMARY KEY,
  nfc_uid TEXT NOT NULL UNIQUE,
  mssv TEXT NOT NULL REFERENCES public.students(mssv) ON DELETE CASCADE,
  label TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_nfc_cards_mssv ON public.nfc_cards(mssv);

DROP TRIGGER IF EXISTS trg_nfc_cards_updated_at ON public.nfc_cards;
CREATE TRIGGER trg_nfc_cards_updated_at
  BEFORE UPDATE ON public.nfc_cards
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.nfc_cards ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "nfc_cards_select_authenticated" ON public.nfc_cards;
CREATE POLICY "nfc_cards_select_authenticated"
  ON public.nfc_cards
  FOR SELECT
  TO authenticated
  USING (public.is_admin() OR mssv = public.current_user_mssv());

DROP POLICY IF EXISTS "nfc_cards_admin_write" ON public.nfc_cards;
CREATE POLICY "nfc_cards_admin_write"
  ON public.nfc_cards
  FOR ALL
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());
