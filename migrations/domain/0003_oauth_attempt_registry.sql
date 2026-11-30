-- Browser-scoped OAuth attempts and pending native logout. No grants are applied.
CREATE TABLE public.epilaniya_oauth_lineages (
  lineage_hash text PRIMARY KEY CHECK (lineage_hash ~ '^[0-9a-f]{64}$'),
  generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
  expires_at timestamptz NOT NULL,
  logout_session_hash text,
  logout_cookie_hash text,
  logout_pending boolean NOT NULL DEFAULT false
);
CREATE TABLE public.epilaniya_oauth_attempts (
  attempt_hash text PRIMARY KEY CHECK (attempt_hash ~ '^[0-9a-f]{64}$'),
  lineage_hash text NOT NULL REFERENCES public.epilaniya_oauth_lineages(lineage_hash),
  generation bigint NOT NULL CHECK (generation >= 0),
  expires_at timestamptz NOT NULL,
  session_hash text UNIQUE REFERENCES public.epilaniya_frontend_sessions(id_hash) ON DELETE SET NULL,
  completed boolean NOT NULL DEFAULT false
);
CREATE INDEX epilaniya_oauth_attempts_lineage_idx ON public.epilaniya_oauth_attempts (lineage_hash, generation);
CREATE INDEX epilaniya_oauth_attempts_expiry_idx ON public.epilaniya_oauth_attempts (expires_at);
REVOKE ALL ON public.epilaniya_oauth_lineages, public.epilaniya_oauth_attempts FROM PUBLIC;
