-- Draft bills: a new bill stays with the admin, who can edit it, until the admin sends it to the
-- client to check the dates (review_status 'awaiting_client') or makes it final straight away.
-- Clients can't see draft bills, or anything attached to them.

DO $$
DECLARE _c text;
BEGIN
  FOR _c IN
    SELECT con.conname FROM pg_constraint con
     WHERE con.conrelid = 'public.bills'::regclass AND con.contype = 'c'
       AND pg_get_constraintdef(con.oid) ILIKE '%review_status%'
  LOOP
    EXECUTE format('ALTER TABLE public.bills DROP CONSTRAINT %I', _c);
  END LOOP;
END $$;

ALTER TABLE public.bills
  ADD CONSTRAINT bills_review_status_check
    CHECK (review_status IN ('draft', 'awaiting_client', 'changes_requested', 'final')),
  ALTER COLUMN review_status SET DEFAULT 'draft';

DROP POLICY IF EXISTS "bills: read" ON public.bills;
CREATE POLICY "bills: read" ON public.bills FOR SELECT USING (
  (parent_id = auth.uid() AND public.is_approved() AND review_status <> 'draft') OR public.is_admin()
);

CREATE OR REPLACE FUNCTION public.owns_bill(_bill_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $fn$ SELECT EXISTS (
  SELECT 1 FROM public.bills WHERE id = _bill_id AND parent_id = auth.uid() AND review_status <> 'draft'
) $fn$;
