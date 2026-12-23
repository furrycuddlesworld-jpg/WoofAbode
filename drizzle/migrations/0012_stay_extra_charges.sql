-- Extra charges on a home boarding stay, such as early entry or late exit.
-- A list of {"label": text, "amount": number} the admin fills in from the bill's Recalculate window.
-- They are billed in the month the stay ends and shown to the client as their own bill lines.
ALTER TABLE public.stays
  ADD COLUMN IF NOT EXISTS extra_charges jsonb NOT NULL DEFAULT '[]'::jsonb;
