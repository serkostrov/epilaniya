-- Only the dedicated frontend registry role needs SELECT, INSERT, UPDATE and DELETE
-- on this table. Grant those explicitly to the selected deployment role.
CREATE TABLE public.epilaniya_frontend_sessions (
  id_hash text PRIMARY KEY CHECK (id_hash ~ '^[0-9a-f]{64}$'),
  payload text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX epilaniya_frontend_sessions_expiry_idx ON public.epilaniya_frontend_sessions (expires_at);
REVOKE ALL ON public.epilaniya_frontend_sessions FROM PUBLIC;
