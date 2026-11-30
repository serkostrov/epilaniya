CREATE OR REPLACE FUNCTION public.epilaniya_valid_bonus_accrual_program(program jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public AS $$
DECLARE
  tier jsonb;
  threshold bigint;
  previous_threshold bigint := 0;
BEGIN
  IF program IS NULL THEN RETURN true; END IF;
  IF jsonb_typeof(program) <> 'object' OR
    (program - ARRAY['sourceProgramId', 'basis', 'lotExpiresAfterMonths', 'tiers']) <> '{}' OR
    NOT (program ?& ARRAY['sourceProgramId', 'basis', 'lotExpiresAfterMonths', 'tiers']) OR
    jsonb_typeof(program->'sourceProgramId') <> 'string' OR
    program->>'sourceProgramId' !~ '^[1-9][0-9]{0,18}$' OR
    jsonb_typeof(program->'basis') <> 'string' OR program->>'basis' <> 'paid_eligible_services' OR
    jsonb_typeof(program->'lotExpiresAfterMonths') <> 'number' OR
    program->>'lotExpiresAfterMonths' !~ '^[1-9][0-9]{0,2}$' OR
    jsonb_typeof(program->'tiers') <> 'array' THEN
    RETURN false;
  END IF;
  IF jsonb_array_length(program->'tiers') NOT BETWEEN 1 AND 20 THEN RETURN false; END IF;
  FOR tier IN SELECT value FROM jsonb_array_elements(program->'tiers') LOOP
    IF jsonb_typeof(tier) <> 'object' OR
      (tier - ARRAY['minimumPaidMinor', 'rateBps']) <> '{}' OR
      NOT (tier ?& ARRAY['minimumPaidMinor', 'rateBps']) OR
      jsonb_typeof(tier->'minimumPaidMinor') <> 'string' OR
      tier->>'minimumPaidMinor' !~ '^[1-9][0-9]{0,14}$' OR
      jsonb_typeof(tier->'rateBps') <> 'number' OR
      tier->>'rateBps' !~ '^([1-9][0-9]{0,3}|10000)$' THEN
      RETURN false;
    END IF;
    threshold := (tier->>'minimumPaidMinor')::bigint;
    IF threshold <= previous_threshold THEN RETURN false; END IF;
    previous_threshold := threshold;
  END LOOP;
  RETURN true;
END;
$$;

CREATE TABLE IF NOT EXISTS public.epilaniya_client_bonus_card_policy (
  network_id bigint NOT NULL CHECK (network_id > 0),
  card_type_id text NOT NULL CHECK (card_type_id ~ '^[1-9][0-9]{0,18}$'),
  version integer NOT NULL CHECK (version > 0),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 240),
  source_system text NOT NULL CHECK (length(btrim(source_system)) BETWEEN 1 AND 80),
  source_tenant text NOT NULL CHECK (length(btrim(source_tenant)) BETWEEN 1 AND 160),
  source_type_id text NOT NULL CHECK (source_type_id ~ '^[1-9][0-9]{0,18}$'),
  effective_at timestamptz NOT NULL CHECK (isfinite(effective_at)),
  enabled boolean NOT NULL,
  branch_ids bigint[] NOT NULL CHECK (array_ndims(branch_ids) = 1 AND cardinality(branch_ids) BETWEEN 1 AND 1000
    AND array_position(branch_ids, NULL) IS NULL AND 0 < ALL(branch_ids)),
  auto_issue boolean NOT NULL,
  card_inactive_days integer CHECK (card_inactive_days > 0),
  redemption_services text NOT NULL CHECK (redemption_services IN ('all', 'selected', 'none')),
  redemption_goods text NOT NULL CHECK (redemption_goods IN ('all', 'selected', 'none')),
  redemption_catalog jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(redemption_catalog) = 'object'),
  redemption_max_bps integer CHECK (redemption_max_bps BETWEEN 1 AND 10000),
  accrual_program jsonb CHECK (public.epilaniya_valid_bonus_accrual_program(accrual_program)),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (network_id, card_type_id, version),
  UNIQUE (network_id, card_type_id, effective_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS epilaniya_client_bonus_cards_native_type
  ON public.epilaniya_client_bonus_cards (network_id, client_id, source_card_type_id)
  WHERE source_system = 'crm' AND source_tenant = 'native' AND source_card_type_id IS NOT NULL;

DROP TRIGGER IF EXISTS epilaniya_client_bonus_card_policy_append_only ON public.epilaniya_client_bonus_card_policy;
CREATE TRIGGER epilaniya_client_bonus_card_policy_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON public.epilaniya_client_bonus_card_policy
  FOR EACH STATEMENT EXECUTE FUNCTION public.epilaniya_reject_bonus_history_mutation();

REVOKE ALL ON public.epilaniya_client_bonus_card_policy FROM PUBLIC;
