import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildQueryIndexPlan, ensureQueryIndexes } from '../../modules/domain/query-indexes.mjs';
import { ROOT } from '../../modules/domain/config.mjs';
import { identifier } from '../../modules/domain/store.mjs';

const handles = ['leads', 'clients', 'client_contacts', 'messages', 'calls', 'visits', 'sales', 'sales_tasks', 'audit_events', 'touchpoints', 'sale_items', 'service_deliveries', 'refunds', 'refund_items', 'money_movements', 'receivables', 'payment_allocations', 'client_products', 'client_product_units', 'product_movements', 'accounting_entries', 'calculation_runs', 'payroll_lines', 'employee_targets', 'attendance_records', 'work_intervals'];

function fakeRegistry(namespaceID = '998') {
  return {
    namespaceID,
    modules: Object.fromEntries(handles.map((handle, index) => [handle, { moduleID: String(7000 + index), table: handle === 'leads' || handle === 'clients' || handle === 'sales_tasks' ? 'compose_record' : `epilaniya_${handle}` }])),
  };
}

test('query index plan is targeted, expression-compatible and identity-aware', () => {
  const registry = fakeRegistry();
  const plan = buildQueryIndexPlan(registry);
  assert.equal(plan.length, 50);
  assert.ok(plan.every(index => index.name.length <= 63));
  assert.ok(plan.every(index => /^epi_qi_[a-z0-9_]+$/.test(index.name)));
  assert.ok(plan.every(index => index.sql.startsWith('CREATE INDEX IF NOT EXISTS')));
  assert.ok(plan.every(index => index.sql.includes('deleted_at IS NULL')));
  assert.ok(plan.every(index => !/DROP\s+INDEX/i.test(index.sql)));

  const leadIndexes = plan.filter(index => index.handle === 'leads');
  assert.equal(leadIndexes.length, 2);
  assert.ok(leadIndexes.some(index => index.sql.includes(`"values"->'stage_id'->>0`) && index.sql.includes(`"values"->'branch_id'->>0`) && index.sql.includes('created_at DESC NULLS LAST')));
  assert.ok(leadIndexes.every(index => index.sql.includes('rel_module=7000') && index.sql.includes('rel_namespace=998')));

  const fullName = plan.find(index => index.handle === 'clients');
  assert.match(fullName.sql, /COLLATE "und-x-icu"/);
  assert.match(fullName.sql, /gin_trgm_ops/);
  const contacts = plan.filter(index => index.handle === 'client_contacts');
  assert.equal(contacts.length, 3);
  assert.ok(contacts.some(index => index.sql.includes("regexp_replace((\"values\"->'normalized_value'->>0),'[^0-9]','','g')")));

  const timeline = plan.filter(index => ['network_thread_client_occurred', 'network_lead_started', 'network_lead_created', 'network_lead_sold', 'network_lead_done', 'network_lead_due_open'].includes(index.key));
  assert.equal(timeline.length, 6);
  assert.ok(timeline.some(index => index.sql.includes(`"values"->'thread_id'->>0`) && index.sql.includes(`"values"->'occurred_at'->>0`)));
  assert.ok(timeline.some(index => index.sql.includes(`"values"->'lead_id'->>0`)));
  const audit = plan.find(index => index.handle === 'audit_events');
  assert.match(audit.sql, /entity_kind/);
  assert.match(audit.sql, /record_id/);
  assert.match(audit.sql, /occurred_at/);
  // read-query uses pg_input_is_valid plus casts for typed fields. Those casts
  // are STABLE in PostgreSQL, so the plan intentionally indexes raw ISO text
  // only where it is used for narrowing; no non-immutable timestamptz cast is
  // smuggled into an expression index.
  assert.ok(plan.every(index => !/::(?:timestamp|timestamptz|date)/.test(index.sql)));

  const reportingKeys = new Set(['network_client_sold', 'network_client_started', 'network_client_occurred', 'network_client_approved', 'network_client_due', 'network_client_id', 'network_sale', 'network_sale_item', 'network_visit', 'network_refund', 'network_money_movement', 'network_receivable', 'network_client_product', 'network_unit', 'network_service_delivery', 'network_expense', 'network_policy_source_record', 'network_cash_account_state', 'network_destination_kind_state', 'network_money_movement_state', 'network_operation', 'network_reverses', 'network_seller_client', 'network_employee_client', 'network_kind_state_period', 'network_supersedes', 'network_payroll_run_adjusts_line', 'network_employee', 'network_employee_branch_work_date']);
  const reporting = plan.filter(index => reportingKeys.has(index.key));
  assert.equal(reporting.length, 37);
  assert.ok(reporting.some(index => index.handle === 'sales' && index.sql.includes(`"values"->'client_id'->>0`) && index.sql.includes(', id ASC')));
  assert.ok(reporting.some(index => index.handle === 'service_deliveries' && index.sql.includes(`"values"->'client_id'->>0`) && index.sql.includes(', id ASC')));
  assert.ok(reporting.some(index => index.handle === 'client_products' && index.sql.includes(`"values"->'client_id'->>0`) && index.sql.includes(', id ASC')));
  assert.ok(reporting.some(index => index.sql.includes(`"values"->'sale_item_id'->>0`)));
  assert.ok(reporting.some(index => index.sql.includes(`"values"->'money_movement_id'->>0`)));
  assert.ok(reporting.some(index => index.sql.includes(`"values"->'receivable_id'->>0`)));
  assert.ok(reporting.some(index => index.sql.includes(`"values"->'client_product_id'->>0`)));
  assert.ok(reporting.some(index => index.handle === 'service_deliveries' && index.sql.includes(`"values"->'visit_id'->>0`)));

  const cashSource = plan.find(index => index.key === 'network_cash_account_state');
  const cashDestination = plan.find(index => index.key === 'network_destination_kind_state');
  assert.ok(cashSource.sql.includes(`"values"->'cash_account_id'->>0`) && cashSource.sql.includes(`"values"->'state'->>0`));
  assert.ok(cashDestination.sql.includes(`"values"->'destination_account_id'->>0`) && cashDestination.sql.includes(`"values"->'kind'->>0`) && cashDestination.sql.includes(`"values"->'state'->>0`));
  assert.ok(plan.some(index => index.handle === 'sales' && index.key === 'network_seller_client' && index.sql.includes(`"values"->'seller_id'->>0`) && index.sql.includes(`"values"->'client_id'->>0`)));
  assert.ok(plan.some(index => index.handle === 'service_deliveries' && index.key === 'network_employee_client' && index.sql.includes(`"values"->'employee_id'->>0`) && index.sql.includes(`"values"->'client_id'->>0`)));
  assert.ok(plan.some(index => index.handle === 'visits' && index.key === 'network_employee_client' && index.sql.includes(`"values"->'employee_id'->>0`) && index.sql.includes(`"values"->'client_id'->>0`)));
  assert.ok(plan.some(index => index.handle === 'calculation_runs' && index.key === 'network_kind_state_period' && ['kind', 'state', 'period_from', 'period_to'].every(field => index.sql.includes(`"values"->'${field}'->>0`))));
  assert.ok(plan.some(index => index.handle === 'calculation_runs' && index.key === 'network_supersedes' && index.sql.includes(`"values"->'supersedes_id'->>0`)));
  assert.ok(plan.some(index => index.handle === 'payroll_lines' && index.key === 'network_payroll_run_adjusts_line' && index.sql.includes(`"values"->'payroll_run_id'->>0`) && index.sql.includes(`"values"->'adjusts_line_id'->>0`)));
  assert.ok(plan.some(index => index.handle === 'employee_targets' && index.key === 'network_employee' && index.sql.includes(`"values"->'employee_id'->>0`)));
  assert.ok(plan.some(index => index.handle === 'attendance_records' && index.key === 'network_employee_branch_work_date' && ['employee_id', 'branch_id', 'work_date'].every(field => index.sql.includes(`"values"->'${field}'->>0`))));
  assert.ok(plan.some(index => index.handle === 'work_intervals' && index.key === 'network_employee' && index.sql.includes(`"values"->'employee_id'->>0`)));
  assert.ok(plan.some(index => index.handle === 'refunds' && index.key === 'network_money_movement_state' && index.sql.includes(`"values"->'money_movement_id'->>0`)));
  assert.ok(plan.some(index => index.handle === 'payment_allocations' && index.key === 'network_operation' && index.sql.includes(`"values"->'operation_id'->>0`)));
  assert.ok(plan.some(index => index.handle === 'payment_allocations' && index.key === 'network_reverses' && index.sql.includes(`"values"->'reverses_id'->>0`)));

  const changedIdentity = buildQueryIndexPlan(fakeRegistry('999'));
  assert.notEqual(plan[0].name, changedIdentity[0].name);
  assert.match(changedIdentity[0].sql, /rel_namespace=999/);
});

test('ensureQueryIndexes is idempotent and never drops data or indexes', async () => {
  const tx = { registry: fakeRegistry(), queries: [], async query(sql) { this.queries.push(sql); return { rows: [] }; } };
  const first = await ensureQueryIndexes(tx);
  const firstSql = [...tx.queries];
  const second = await ensureQueryIndexes(tx);
  assert.equal(first.extension, 'pg_trgm');
  assert.equal(first.indexes.length, 50);
  assert.equal(second.indexes.length, 50);
  assert.equal(tx.queries.length, 2 * (1 + first.indexes.length));
  assert.ok(firstSql.every(sql => sql.startsWith('CREATE EXTENSION') || sql.startsWith('CREATE INDEX IF NOT EXISTS')));
  assert.ok(tx.queries.every(sql => !/DROP\s+(INDEX|TABLE|DATA)/i.test(sql)));
  assert.deepEqual(first.indexes.map(index => index.sql), second.indexes.map(index => index.sql));
});

async function liveExplain(buildQuery) {
  const fixture = JSON.parse(fs.readFileSync(`${ROOT}/.runtime/test-fixture.json`, 'utf8'));
  const operator = JSON.parse(fs.readFileSync(`${ROOT}/.runtime/frontend-operator.json`, 'utf8'));
  assert.equal(operator.testOnly, true);
  const { Database } = await import('../../modules/domain/store.mjs');
  const db = new Database();
  try {
    return await db.transaction(async tx => {
      const { sql, args } = await buildQuery(tx, fixture);
      const before = await tx.query(sql, args);
      const ensured = await ensureQueryIndexes(tx);
      const after = await tx.query(sql, args);
      return { ensured, before: before.rows.map(row => row['QUERY PLAN']), after: after.rows.map(row => row['QUERY PLAN']) };
    }, { actorId: String(operator.userId ?? operator.userID ?? operator.id), networkId: fixture.networkId });
  } finally {
    await db.close();
  }
}

test('live TEST applies query indexes and explains the lead list before and after', { skip: process.env.EPILANIYA_LIVE_TESTS !== '1' }, async () => {
  const report = await liveExplain(async (tx, fixture) => {
    const module = tx.module('leads');
    const stages = await tx.list('lifecycle_states', { where: { entity_kind: 'lead', active: 'true' }, limit: 1 });
    const stageId = stages[0]?.recordID ?? '0';
    return {
      sql: `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
        SELECT r.id FROM ${identifier(module.table)} r
        WHERE r.rel_module=$1 AND r.rel_namespace=$2 AND r.deleted_at IS NULL
          AND r."values"->'network_id'->>0=$3
          AND r."values"->'stage_id'->>0=$4
          AND r."values"->'branch_id'->>0=$5
        ORDER BY r.created_at DESC NULLS LAST, r.id DESC LIMIT 20`,
      args: [String(module.moduleID), String(tx.registry.namespaceID), String(fixture.networkId), stageId, String(fixture.branchA)],
    };
  });
  assert.equal(report.ensured.extension, 'pg_trgm');
  assert.equal(report.ensured.indexes.length, 50);
  assert.ok(report.before.length > 0);
  assert.ok(report.after.length > 0);
});

test('live TEST explains the cash source/destination join before and after', { skip: process.env.EPILANIYA_LIVE_TESTS !== '1' }, async () => {
  const report = await liveExplain(async tx => {
    const account = tx.module('cash_accounts');
    const movements = tx.module('money_movements');
    return {
      sql: `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
        SELECT a.id FROM ${identifier(account.table)} a
        JOIN ${identifier(movements.table)} m
          ON m.rel_module=$4 AND m.rel_namespace=$2 AND m.deleted_at IS NULL
         AND m."values"->'network_id'->>0=$3
         AND m."values"->'state'->>0='posted'
         AND (m."values"->'cash_account_id'->>0=a.id::text
              OR (m."values"->'kind'->>0='transfer' AND m."values"->'destination_account_id'->>0=a.id::text))
        WHERE a.rel_module=$1 AND a.rel_namespace=$2 AND a.deleted_at IS NULL
          AND a."values"->'network_id'->>0=$3
        ORDER BY a.id LIMIT 20`,
      args: [String(account.moduleID), String(tx.registry.namespaceID), String(tx.networkId), String(movements.moduleID)],
    };
  });
  assert.equal(report.ensured.extension, 'pg_trgm');
  assert.equal(report.ensured.indexes.length, 50);
  assert.ok(report.before.length > 0);
  assert.ok(report.after.length > 0);
});

test('live TEST explains payroll candidate seller/employee client paths before and after', { skip: process.env.EPILANIYA_LIVE_TESTS !== '1' }, async () => {
  const report = await liveExplain(async (tx, fixture) => {
    const namespace = BigInt(tx.registry.namespaceID);
    const network = '$1';
    const employee = '$2';
    const value = (field) => `r."values"->'${field}'->>0`;
    const scope = (module) => `r.rel_module=${BigInt(module.moduleID)} AND r.rel_namespace=${namespace} AND r.deleted_at IS NULL AND ${value('network_id')}=${network}`;
    const branch = (module, field) => `SELECT r.id,${value('client_id')} AS client_id FROM ${identifier(module.table)} r WHERE ${scope(module)} AND ${value(field)}=${employee}`;
    return {
      sql: `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
        SELECT candidates.id,candidates.client_id
        FROM (${branch(tx.module('sales'), 'seller_id')}
              UNION ALL ${branch(tx.module('service_deliveries'), 'employee_id')}
              UNION ALL ${branch(tx.module('visits'), 'employee_id')}) candidates
        ORDER BY candidates.id LIMIT 50`,
      args: [String(tx.networkId), String(fixture.employeeId)],
    };
  });
  assert.equal(report.ensured.extension, 'pg_trgm');
  assert.equal(report.ensured.indexes.length, 50);
  assert.ok(report.before.length > 0);
  assert.ok(report.after.length > 0);
});
