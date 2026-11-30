CREATE TABLE IF NOT EXISTS public.epilaniya_payroll_bonus_basis (
  network_id bigint NOT NULL CHECK (network_id > 0),
  branch_id bigint NOT NULL CHECK (branch_id > 0),
  scheme_id bigint NOT NULL CHECK (scheme_id > 0),
  version integer NOT NULL CHECK (version > 0),
  effective_from date NOT NULL CHECK (isfinite(effective_from)),
  basis text NOT NULL CHECK (basis IN ('net_service_price', 'paid_money')),
  actor_id bigint NOT NULL CHECK (actor_id > 0),
  operation_id bigint NOT NULL CHECK (operation_id > 0),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (network_id, branch_id, scheme_id, effective_from),
  UNIQUE (network_id, branch_id, scheme_id, version),
  UNIQUE (network_id, operation_id)
);

CREATE OR REPLACE FUNCTION public.epilaniya_mark_bonus_payroll_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF to_regclass('public.epilaniya_payroll_source_tracking') IS NULL THEN RETURN NULL; END IF;
  INSERT INTO public.epilaniya_payroll_source_changes (network_id, change_xid)
  SELECT NEW.network_id, pg_current_xact_id()
  FROM public.epilaniya_payroll_source_tracking WHERE network_id = NEW.network_id
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS epilaniya_payroll_bonus_basis_append_only ON public.epilaniya_payroll_bonus_basis;
CREATE TRIGGER epilaniya_payroll_bonus_basis_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON public.epilaniya_payroll_bonus_basis
  FOR EACH STATEMENT EXECUTE FUNCTION public.epilaniya_reject_bonus_history_mutation();

CREATE OR REPLACE TRIGGER epilaniya_payroll_bonus_basis_changed
  AFTER INSERT ON public.epilaniya_payroll_bonus_basis
  FOR EACH ROW EXECUTE FUNCTION public.epilaniya_mark_bonus_payroll_changed();

CREATE OR REPLACE TRIGGER epilaniya_bonus_allocations_payroll_changed
  AFTER INSERT ON public.epilaniya_bonus_allocations
  FOR EACH ROW EXECUTE FUNCTION public.epilaniya_mark_bonus_payroll_changed();

DO $$ BEGIN
  IF to_regclass('public.epilaniya_payroll_month_projection') IS NOT NULL THEN
    UPDATE public.epilaniya_payroll_month_projection SET source_snapshot = NULL WHERE source_snapshot IS NOT NULL;
  END IF;
END $$;

REVOKE ALL ON public.epilaniya_payroll_bonus_basis FROM PUBLIC;
