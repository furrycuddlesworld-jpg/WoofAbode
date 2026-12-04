-- Clients check the boarding dates on their bill before paying.
-- A bill starts as "awaiting_client". The client either confirms the dates (the bill becomes
-- "final") or sends date changes ("changes_requested"). The admin accepts or rejects each change
-- and then makes the bill final. Only a final bill can be paid by the client. Paid bills never change.

ALTER TABLE public.bills
  ADD COLUMN IF NOT EXISTS review_status text NOT NULL DEFAULT 'awaiting_client'
    CHECK (review_status IN ('awaiting_client', 'changes_requested', 'final')),
  ADD COLUMN IF NOT EXISTS client_note text,
  ADD COLUMN IF NOT EXISTS client_reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS finalized_at timestamptz;

-- Bills made before this change: anything paid, partly paid or with a payment submitted stays
-- payable as it is. Unpaid bills wait for the client to check the dates.
UPDATE public.bills b
   SET review_status = 'final', finalized_at = now()
 WHERE b.paid > 0
    OR b.status <> 'pending'
    OR EXISTS (SELECT 1 FROM public.payments p WHERE p.bill_id = b.id AND p.status <> 'rejected');

CREATE TABLE IF NOT EXISTS public.bill_date_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_id uuid NOT NULL REFERENCES public.bills (id) ON DELETE CASCADE,
  dog_id uuid NOT NULL REFERENCES public.dogs (id) ON DELETE CASCADE,
  -- day_remove: a billed day boarding day the dog did not come. day_add: a day the dog came
  -- that is not on the bill. stay_dates: different start/end dates for a home boarding stay.
  change text NOT NULL CHECK (change IN ('day_remove', 'day_add', 'stay_dates')),
  date date,
  stay_id uuid REFERENCES public.stays (id) ON DELETE CASCADE,
  current_start date,
  current_end date,
  proposed_start date,
  proposed_end date,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  admin_note text,
  created_by uuid REFERENCES auth.users (id) DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CHECK (
    (change IN ('day_remove', 'day_add') AND date IS NOT NULL)
    OR (change = 'stay_dates' AND stay_id IS NOT NULL AND proposed_start IS NOT NULL
        AND proposed_end IS NOT NULL AND proposed_end >= proposed_start)
  )
);
CREATE INDEX IF NOT EXISTS bill_date_changes_bill_idx ON public.bill_date_changes (bill_id);

ALTER TABLE public.bill_date_changes ENABLE ROW LEVEL SECURITY;
CREATE POLICY "bill changes: read" ON public.bill_date_changes FOR SELECT
  USING (public.owns_bill(bill_id) OR public.is_admin());
CREATE POLICY "bill changes: admin write" ON public.bill_date_changes FOR ALL
  USING (public.is_admin()) WITH CHECK (public.is_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON public.bill_date_changes TO authenticated;
GRANT ALL ON public.bill_date_changes TO service_role;

-- True when the client may pay this bill: it is final and not yet fully paid.
CREATE OR REPLACE FUNCTION public.bill_payable(_bill_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$ SELECT EXISTS (SELECT 1 FROM public.bills WHERE id = _bill_id AND review_status = 'final' AND status <> 'paid') $$;

DROP POLICY IF EXISTS "payments: parent submit" ON public.payments;
CREATE POLICY "payments: parent submit" ON public.payments FOR INSERT
  WITH CHECK (
    (public.owns_bill(bill_id) AND public.is_approved() AND status = 'to_confirm' AND public.bill_payable(bill_id))
    OR public.is_admin()
  );

-- The client's answer: confirm the dates (no changes, no note) or send changes for the admin.
-- _changes is a JSON array of {change, dog_id, date} or {change: 'stay_dates', dog_id, stay_id,
-- current_start, current_end, proposed_start, proposed_end}. Returns the bill's new review_status.
CREATE OR REPLACE FUNCTION public.submit_bill_review(_bill_id uuid, _changes jsonb DEFAULT '[]'::jsonb, _note text DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  _bill public.bills;
  _c jsonb;
  _count int := 0;
  _note_clean text := nullif(btrim(coalesce(_note, '')), '');
  _status text;
  _parent_name text;
BEGIN
  SELECT * INTO _bill FROM public.bills WHERE id = _bill_id FOR UPDATE;
  IF _bill.id IS NULL OR _bill.parent_id <> auth.uid() OR NOT public.is_approved() THEN
    RAISE EXCEPTION 'Bill not found';
  END IF;
  IF _bill.status = 'paid' THEN
    RAISE EXCEPTION 'This bill is already paid, so it can''t be changed.';
  END IF;
  IF _bill.review_status <> 'awaiting_client' THEN
    RAISE EXCEPTION 'The dates on this bill have already been checked.';
  END IF;

  FOR _c IN SELECT * FROM jsonb_array_elements(coalesce(_changes, '[]'::jsonb)) LOOP
    IF NOT EXISTS (SELECT 1 FROM public.dogs WHERE id = (_c->>'dog_id')::uuid AND owner_id = auth.uid()) THEN
      RAISE EXCEPTION 'That dog is not on your account.';
    END IF;
    IF _c->>'change' IN ('day_remove', 'day_add') THEN
      IF to_char((_c->>'date')::date, 'YYYY-MM') <> _bill.month THEN
        RAISE EXCEPTION 'Day boarding dates must be in the bill''s month.';
      END IF;
    ELSIF _c->>'change' = 'stay_dates' THEN
      IF NOT EXISTS (SELECT 1 FROM public.stays WHERE id = (_c->>'stay_id')::uuid AND dog_id = (_c->>'dog_id')::uuid) THEN
        RAISE EXCEPTION 'That stay is not on your account.';
      END IF;
      IF (_c->>'proposed_end')::date < (_c->>'proposed_start')::date THEN
        RAISE EXCEPTION 'A stay can''t end before it starts.';
      END IF;
    ELSE
      RAISE EXCEPTION 'Unknown change.';
    END IF;
    INSERT INTO public.bill_date_changes
      (bill_id, dog_id, change, date, stay_id, current_start, current_end, proposed_start, proposed_end)
    VALUES (
      _bill_id, (_c->>'dog_id')::uuid, _c->>'change', (_c->>'date')::date, (_c->>'stay_id')::uuid,
      (_c->>'current_start')::date, (_c->>'current_end')::date,
      (_c->>'proposed_start')::date, (_c->>'proposed_end')::date
    );
    _count := _count + 1;
  END LOOP;

  _status := CASE WHEN _count > 0 OR _note_clean IS NOT NULL THEN 'changes_requested' ELSE 'final' END;
  UPDATE public.bills
     SET review_status = _status,
         client_note = _note_clean,
         client_reviewed_at = now(),
         finalized_at = CASE WHEN _status = 'final' THEN now() ELSE NULL END
   WHERE id = _bill_id;

  IF _status = 'changes_requested' THEN
    SELECT coalesce(nullif(full_name, ''), email) INTO _parent_name FROM public.profiles WHERE id = auth.uid();
    INSERT INTO public.notifications (user_id, title, body, link)
    SELECT ur.user_id,
           _parent_name || ' asked for date changes on their ' || to_char(to_date(_bill.month, 'YYYY-MM'), 'FMMonth YYYY') || ' bill',
           CASE WHEN _count > 0 THEN _count || ' change' || CASE WHEN _count = 1 THEN '' ELSE 's' END || ' to accept or reject' ELSE _note_clean END,
           '/bills/' || _bill_id
      FROM public.user_roles ur
     WHERE ur.role = 'admin';
  END IF;
  RETURN _status;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_bill_review(uuid, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_bill_review(uuid, jsonb, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.bill_payable(uuid) TO authenticated;
