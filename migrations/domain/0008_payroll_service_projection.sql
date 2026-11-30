CREATE TABLE public.epilaniya_payroll_source_tracking (
  network_id bigint PRIMARY KEY,
  registry_hash text NOT NULL
);

CREATE TABLE public.epilaniya_payroll_source_changes (
  network_id bigint NOT NULL REFERENCES public.epilaniya_payroll_source_tracking,
  change_xid xid8 NOT NULL,
  PRIMARY KEY (network_id, change_xid)
);

CREATE TABLE public.epilaniya_payroll_month_projection (
  network_id bigint NOT NULL REFERENCES public.epilaniya_payroll_source_tracking,
  month_start date NOT NULL CHECK (extract(day FROM month_start) = 1),
  source_snapshot pg_snapshot,
  calculated_at timestamptz,
  valid_until timestamptz,
  has_period_components boolean NOT NULL DEFAULT false,
  issues jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY (network_id, month_start)
);

CREATE TABLE public.epilaniya_payroll_service_accruals (
  network_id bigint NOT NULL,
  month_start date NOT NULL,
  work_date date NOT NULL,
  branch_id bigint NOT NULL,
  employee_id bigint NOT NULL,
  source_key text NOT NULL,
  amount_minor bigint NOT NULL,
  base_minor bigint NOT NULL,
  calculation jsonb NOT NULL,
  PRIMARY KEY (network_id, month_start, branch_id, employee_id, source_key),
  FOREIGN KEY (network_id, month_start) REFERENCES public.epilaniya_payroll_month_projection ON DELETE CASCADE
);

CREATE TABLE public.epilaniya_payroll_daily_totals (
  network_id bigint NOT NULL,
  month_start date NOT NULL,
  work_date date NOT NULL,
  branch_id bigint NOT NULL,
  employee_id bigint NOT NULL,
  amount_minor bigint NOT NULL,
  from_crm boolean NOT NULL,
  from_yclients boolean NOT NULL,
  PRIMARY KEY (network_id, month_start, branch_id, work_date, employee_id),
  FOREIGN KEY (network_id, month_start) REFERENCES public.epilaniya_payroll_month_projection ON DELETE CASCADE
);

CREATE INDEX epilaniya_payroll_daily_network_range
  ON public.epilaniya_payroll_daily_totals (network_id, month_start, work_date, branch_id, employee_id);

CREATE TABLE public.epilaniya_payroll_period_components (
  network_id bigint NOT NULL,
  month_start date NOT NULL,
  branch_id bigint NOT NULL,
  employee_id bigint NOT NULL,
  amount_minor bigint NOT NULL,
  from_crm boolean NOT NULL,
  PRIMARY KEY (network_id, month_start, branch_id, employee_id),
  FOREIGN KEY (network_id, month_start) REFERENCES public.epilaniya_payroll_month_projection ON DELETE CASCADE
);

REVOKE ALL ON public.epilaniya_payroll_source_tracking, public.epilaniya_payroll_source_changes, public.epilaniya_payroll_month_projection,
  public.epilaniya_payroll_service_accruals, public.epilaniya_payroll_daily_totals,
  public.epilaniya_payroll_period_components FROM PUBLIC;

CREATE FUNCTION public.epilaniya_mark_payroll_sources_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  old_row jsonb;
  new_row jsonb;
  affected_networks text[];
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    INSERT INTO public.epilaniya_payroll_source_changes(network_id, change_xid)
      SELECT network_id, pg_current_xact_id() FROM public.epilaniya_payroll_source_tracking
      ON CONFLICT DO NOTHING;
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' THEN old_row := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN new_row := to_jsonb(NEW); END IF;
  IF old_row IS NOT NULL AND new_row IS NOT NULL
      AND old_row->'values' IS NOT DISTINCT FROM new_row->'values'
      AND old_row->'deleted_at' IS NOT DISTINCT FROM new_row->'deleted_at'
      AND old_row->'rel_module' IS NOT DISTINCT FROM new_row->'rel_module'
      AND old_row->'rel_namespace' IS NOT DISTINCT FROM new_row->'rel_namespace' THEN
    RETURN NULL;
  END IF;

  SELECT array_agg(row_value->'values'->'network_id'->>0) INTO affected_networks
    FROM unnest(ARRAY[old_row, new_row]) AS source(row_value)
    WHERE row_value->>'rel_namespace' = TG_ARGV[0]
      AND row_value->>'rel_module' = ANY(string_to_array(TG_ARGV[1], ','));
  IF affected_networks IS NOT NULL THEN
    INSERT INTO public.epilaniya_payroll_source_changes(network_id, change_xid)
      SELECT network_id, pg_current_xact_id() FROM public.epilaniya_payroll_source_tracking
      WHERE network_id::text = ANY(affected_networks)
      ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;
