-- Technical state only; no changes to clients, visits or native configuration.
CREATE TABLE epilaniya_public_phone_challenges (
  id text PRIMARY KEY,
  network_id bigint NOT NULL,
  widget_id text NOT NULL,
  config_version text NOT NULL,
  session_hash text NOT NULL,
  browser_hash text NOT NULL,
  phone text NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{7,14}$'),
  method text NOT NULL CHECK (method IN ('vk','telegram','sms')),
  state_hash text NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('pending','processing','verified','failed')),
  provider_subject text,
  provider_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  code_hash text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0 AND attempts <= 5),
  proof_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  consumed_by bigint,
  CHECK (expires_at > created_at),
  CHECK ((status = 'verified') = (verified_at IS NOT NULL))
);
CREATE INDEX epilaniya_public_phone_subject ON epilaniya_public_phone_challenges(method,provider_subject,created_at DESC);
CREATE INDEX epilaniya_public_phone_expiry ON epilaniya_public_phone_challenges(expires_at);

CREATE TABLE epilaniya_public_phone_budgets (
  scope_hash text PRIMARY KEY,
  window_start bigint NOT NULL,
  attempts integer NOT NULL CHECK (attempts > 0),
  expires_at timestamptz NOT NULL
);
CREATE INDEX epilaniya_public_phone_budget_expiry ON epilaniya_public_phone_budgets(expires_at);

CREATE TABLE epilaniya_public_phone_events (
  provider text NOT NULL,
  event_id text NOT NULL,
  event_hash text NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider,event_id)
);
CREATE INDEX epilaniya_public_phone_event_expiry ON epilaniya_public_phone_events(created_at);
