import {requireThat} from '../errors.mjs';
import {digest, identifier} from '../store.mjs';

// Sources used by the CRM payroll plan, including the proof of imported facts.
// Saved periods, payouts and adjustments are read directly by the overview.
const handles = [
  'accounting_entries', 'attendance_records', 'branches', 'calculation_runs', 'certificate_allocations',
  'channels', 'client_product_units', 'client_products', 'clients', 'employee_branches',
  'employee_motivation', 'employee_targets', 'employees', 'external_ids', 'import_runs',
  'legacy_visits', 'lifecycle_states', 'money_movements', 'motivation_components',
  'motivation_schemes', 'payment_allocations', 'payroll_criteria', 'payroll_rules',
  'payroll_scheme_rules', 'payroll_source_facts', 'payroll_source_snapshots', 'product_movements',
  'product_templates', 'receivables', 'refund_items', 'refunds', 'retail_items', 'sale_items',
  'sales', 'service_deliveries', 'service_offers', 'services', 'source_package_snapshots',
  'touchpoints', 'visit_items', 'visits', 'work_intervals',
];

function numericId(value) {
  const id = String(value);
  requireThat(/^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n,
    'PAYROLL_PROJECTION_REGISTRY_INVALID', 'Неверный ID в реестре расчёта зарплаты', 409);
  return id;
}

export function payrollProjectionRegistry(tx) {
  const namespace = numericId(tx.registry.namespaceID);
  const entries = handles.map(handle => {
    const {table, moduleID} = tx.module(handle);
    return {handle, table, moduleId: numericId(moduleID)};
  });
  return {namespace, entries, hash: digest({version:2, namespace, entries})};
}

/** Install observation in the same database as the native records.
 * The caller is the deployment operator on the selected environment. */
export async function registerPayrollProjection(tx, monthStart) {
  const {namespace, entries, hash} = payrollProjectionRegistry(tx);
  await tx.query("SET LOCAL lock_timeout = '2s'");
  await tx.query("SET LOCAL statement_timeout = '30s'");
  await tx.lock(`payroll-projection-registry:${namespace}`);
  await tx.lock(`payroll-projection-worker:${tx.networkId}`);
  await tx.query('LOCK TABLE public.compose_module IN SHARE MODE');
  const modules = (await tx.query(`SELECT handle,id::text,config::jsonb->'dal'->>'ident' AS table_name
    FROM public.compose_module WHERE rel_namespace=$1 AND id=ANY($2::bigint[]) AND deleted_at IS NULL`,
    [namespace, entries.map(entry => entry.moduleId)])).rows;
  requireThat(modules.length === entries.length && entries.every(entry => modules.some(row =>
    row.handle === entry.handle && row.id === entry.moduleId && (row.table_name || 'compose_record') === entry.table)),
  'PAYROLL_PROJECTION_REGISTRY_INVALID', 'Реестр зарплаты расходится с метаданными Corteza', 409);

  const tables = Map.groupBy(entries, entry => entry.table);
  for (const table of [...tables.keys()].sort()) {
    const relation = `public.${identifier(table)}`;
    const suffix = digest([namespace, table]).slice(0, 16);
    const rowTrigger = identifier(`epi_payroll_change_${suffix}`);
    const truncateTrigger = identifier(`epi_payroll_truncate_${suffix}`);
    const ids = tables.get(table).map(entry => entry.moduleId).join(',');
    await tx.query(`LOCK TABLE ${relation} IN SHARE ROW EXCLUSIVE MODE`);
    await tx.query(`CREATE OR REPLACE TRIGGER ${rowTrigger} AFTER INSERT OR UPDATE OR DELETE ON ${relation}
      FOR EACH ROW EXECUTE FUNCTION public.epilaniya_mark_payroll_sources_changed('${namespace}', '${ids}')`);
    // PostgreSQL does not support CREATE OR REPLACE for a statement TRUNCATE trigger
    // on all supported installations. Recreate it while holding the table lock.
    await tx.query(`DROP TRIGGER IF EXISTS ${truncateTrigger} ON ${relation}`);
    await tx.query(`CREATE TRIGGER ${truncateTrigger} AFTER TRUNCATE ON ${relation}
      FOR EACH STATEMENT EXECUTE FUNCTION public.epilaniya_mark_payroll_sources_changed()`);
    await tx.query(`ALTER TABLE ${relation} ENABLE ALWAYS TRIGGER ${rowTrigger}`);
    await tx.query(`ALTER TABLE ${relation} ENABLE ALWAYS TRIGGER ${truncateTrigger}`);
  }

  // Re-registration fences every older result, including observation interrupted
  // while restoring a DB or while native configuration was being migrated.
  await tx.query(`INSERT INTO public.epilaniya_payroll_source_tracking(network_id,registry_hash) VALUES($1,$2)
    ON CONFLICT(network_id) DO UPDATE SET registry_hash=EXCLUDED.registry_hash`, [tx.networkId, hash]);
  await tx.query(`UPDATE public.epilaniya_payroll_month_projection SET source_snapshot=NULL
    WHERE network_id=$1`,[tx.networkId]);
  await tx.query(`INSERT INTO public.epilaniya_payroll_month_projection(network_id,month_start) VALUES($1,$2)
    ON CONFLICT DO NOTHING`, [tx.networkId, monthStart]);
}
