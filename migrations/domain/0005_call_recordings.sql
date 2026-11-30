-- Private WAV storage. This table has no Compose module or native file URL.
CREATE TABLE IF NOT EXISTS public.epilaniya_call_recordings (
  network_id bigint NOT NULL,
  call_id bigint NOT NULL,
  lead_id bigint NOT NULL,
  branch_id bigint NOT NULL,
  audio bytea NOT NULL CHECK (octet_length(audio) BETWEEN 44 AND 33554432),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (network_id, call_id)
);
REVOKE ALL ON public.epilaniya_call_recordings FROM PUBLIC;
