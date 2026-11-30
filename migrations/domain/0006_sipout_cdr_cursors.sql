CREATE TABLE IF NOT EXISTS public.epilaniya_sipout_cdr_cursors (
  network_id bigint NOT NULL,
  connection_id bigint NOT NULL,
  config_hash text NOT NULL,
  cursor_at timestamptz NOT NULL,
  next_poll_at timestamptz NOT NULL DEFAULT '-infinity',
  lease_token text,
  lease_until timestamptz,
  last_error text NOT NULL DEFAULT '',
  unmapped_count integer NOT NULL DEFAULT 0,
  last_unmapped_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (network_id, connection_id)
);
REVOKE ALL ON public.epilaniya_sipout_cdr_cursors FROM PUBLIC;
