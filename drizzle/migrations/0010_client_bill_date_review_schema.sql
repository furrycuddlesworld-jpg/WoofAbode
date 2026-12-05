ALTER TABLE public.bills
  ADD COLUMN IF NOT EXISTS review_status text NOT NULL DEFAULT 'awaiting_client'
    CHECK (review_status IN ('awaiting_client', 'changes_requested', 'final')),
  ADD COLUMN IF NOT EXISTS client_note text,
  ADD COLUMN IF NOT EXISTS client_reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS finalized_at timestamptz;

UPDATE public.bills b
   SET review_status = 'final', finalized_at = now()
 WHERE b.paid > 0
    OR b.status <> 'pending'
    OR EXISTS (SELECT 1 FROM public.payments p WHERE p.bill_id = b.id AND p.status <> 'rejected');

CREATE TABLE IF NOT EXISTS public.bill_date_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_id uuid NOT NULL REFERENCES public.bills (id) ON DELETE CASCADE,
  dog_id uuid NOT NULL REFERENCES public.dogs (id) ON DELETE CASCADE,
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

DROP INDEX IF EXISTS public.bill_date_changes_bill_idx;
CREATE INDEX bill_date_changes_bill_idx ON public.bill_date_changes (bill_id);

ALTER TABLE public.bill_date_changes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "bill changes: read" ON public.bill_date_changes;
CREATE POLICY "bill changes: read" ON public.bill_date_changes FOR SELECT
  TO authenticated
  USING (public.owns_bill(bill_id) OR public.is_admin());

DROP POLICY IF EXISTS "bill changes: admin write" ON public.bill_date_changes;
CREATE POLICY "bill changes: admin write" ON public.bill_date_changes FOR ALL
  TO authenticated
  USING (public.is_admin()) WITH CHECK (public.is_admin());

GRANT SELECT, INSERT, UPDATE, DELETE ON public.bill_date_changes TO authenticated;
GRANT ALL ON public.bill_date_changes TO service_role;