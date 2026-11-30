-- A network-wide SipOut call can belong to a deal without a branch.
ALTER TABLE public.epilaniya_call_recordings ALTER COLUMN branch_id DROP NOT NULL;
