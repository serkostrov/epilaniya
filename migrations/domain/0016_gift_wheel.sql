CREATE TABLE IF NOT EXISTS public.epilaniya_gift_wheel_gifts (
 network_id bigint NOT NULL, widget_id text NOT NULL, operation_key text NOT NULL, input_hash text NOT NULL,
 phone text NOT NULL, client_id bigint NOT NULL, lead_id bigint NOT NULL, code text NOT NULL,
 prize_id text NOT NULL, label text NOT NULL, after_win_text text NOT NULL,
 issued_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
 state text NOT NULL CHECK(state IN ('issued','confirmed','used')), revision integer NOT NULL DEFAULT 1 CHECK(revision > 0),
 PRIMARY KEY(network_id, widget_id, operation_key), UNIQUE(code)
);
CREATE INDEX IF NOT EXISTS epi_gift_phone_attempts ON public.epilaniya_gift_wheel_gifts(network_id,widget_id,phone,issued_at);
CREATE INDEX IF NOT EXISTS epi_gift_lead ON public.epilaniya_gift_wheel_gifts(network_id,lead_id);
REVOKE ALL ON public.epilaniya_gift_wheel_gifts FROM PUBLIC;
