import { identifier } from '../store.mjs';
import { integer } from '../math.mjs';
import { requireThat } from '../errors.mjs';
import { CLIENT_BALANCE_ALLOCATION_ERROR } from '../finance/client-balance.mjs';

const PAGE_SIZE = 500;

const valueAt = (alias, field) => `${alias}."values"->'${field}'->>0`;

function moduleScope(alias, module, namespace, network) {
  return `${alias}.rel_module=${module} AND ${alias}.rel_namespace=${namespace} AND ${alias}.deleted_at IS NULL AND ${valueAt(alias, 'network_id')}=${network}`;
}

function branchScope(alias, branches, param) {
  return branches == null ? '' : ` AND ${valueAt(alias, 'branch_id')}=ANY(${param(branches)}::text[])`;
}

function pageParam(param) {
  return param(PAGE_SIZE);
}

function issue(row, code, details = {}) {
  return {
    code,
    entity: 'attribution_entries',
    id: String(row.entry_id),
    client_id: row.client_id == null ? undefined : String(row.client_id),
    ...details,
  };
}

function cashIssue(row) {
  return {
    code: 'NEGATIVE_CASH_BALANCE',
    entity: 'cash_accounts',
    id: String(row.cash_account_id),
    client_id: undefined,
    balance_minor: integer(row.balance_minor, 'balance_minor').toString(),
  };
}

function allocationIssue(row, code) {
  return {
    code,
    entity: 'payment_allocations',
    id: String(row.allocation_id),
    client_id: undefined,
  };
}

function moneyAllocationIssue(row) {
  return {
    code: 'PAYMENT_OVERALLOCATED',
    entity: 'money_movements',
    id: String(row.movement_id),
    client_id: row.client_id == null ? undefined : String(row.client_id),
    allocated: integer(row.allocated_minor, 'allocated_minor').toString(),
    amount: integer(row.amount_minor, 'amount_minor').toString(),
  };
}

function requirePeriod(p) {
  requireThat(p && typeof p === 'object' && p.end && p.to, 'REPORT_PERIOD_REQUIRED', 'Нужен период отчёта', 422);
  requireThat(Array.isArray(p.to) === false, 'REPORT_PERIOD_INVALID', 'Некорректный период отчёта', 422);
}

function requireBranches(branches) {
  if (branches == null) return;
  requireThat(Array.isArray(branches), 'REPORT_BRANCHES_INVALID', 'Филиалы отчёта должны быть списком', 422);
}

async function* cashGroups(tx, p, branches) {
  const accounts = tx.module('cash_accounts');
  const movements = tx.module('money_movements');
  const namespace = String(tx.registry.namespaceID);
  const network = String(tx.networkId);
  let cursor = '0';

  while (true) {
    const args = [String(accounts.moduleID), namespace, network, String(movements.moduleID), p.end, cursor];
    const param = value => {
      args.push(value);
      return `$${args.length}`;
    };
    const accountBranches = branchScope('a', branches, param);
    const limit = pageParam(param);
    const accountScope = moduleScope('a', '$1', '$2', '$3');
    const movementScope = moduleScope('m', '$4', '$2', '$3');
    const sql = `WITH account_page AS (
 SELECT a.id,
        COALESCE(NULLIF(${valueAt('a', 'opening_balance_minor')},''),'0')::numeric AS opening_balance,
        NULLIF(${valueAt('a', 'opening_balance_at')},'')::timestamptz AS opening_balance_at
 FROM ${identifier(accounts.table)} a
 WHERE ${accountScope} AND a.id>$6::bigint${accountBranches}
 ORDER BY a.id ASC
 LIMIT ${limit}::integer
)
SELECT a.id::text AS cash_account_id,
       (a.opening_balance+COALESCE(SUM(
         CASE WHEN ${valueAt('m', 'cash_account_id')}=a.id::text
              THEN CASE WHEN ${valueAt('m', 'kind')}='receipt'
                        THEN COALESCE(NULLIF(${valueAt('m', 'amount_minor')},''),'0')::numeric
                        ELSE -COALESCE(NULLIF(${valueAt('m', 'amount_minor')},''),'0')::numeric END
              ELSE 0::numeric END
         + CASE WHEN ${valueAt('m', 'kind')}='transfer'
                     AND ${valueAt('m', 'destination_account_id')}=a.id::text
                THEN COALESCE(NULLIF(${valueAt('m', 'amount_minor')},''),'0')::numeric
                ELSE 0::numeric END
       ),0::numeric))::text AS balance_minor
FROM account_page a
LEFT JOIN ${identifier(movements.table)} m
 ON ${movementScope}
 AND ${valueAt('m', 'state')}='posted'
 AND (${valueAt('m', 'occurred_at')})::timestamptz<$5::timestamptz
 AND (a.opening_balance_at IS NULL OR (${valueAt('m', 'occurred_at')})::timestamptz>=a.opening_balance_at)
 AND (${valueAt('m', 'cash_account_id')}=a.id::text OR (${valueAt('m', 'kind')}='transfer' AND ${valueAt('m', 'destination_account_id')}=a.id::text))
GROUP BY a.id,a.opening_balance
ORDER BY a.id ASC`;
    const rows = (await tx.query(sql, args)).rows ?? [];
    requireThat(rows.length <= PAGE_SIZE, 'REPORT_PAGE_OVERFLOW', 'Источник отчёта вернул слишком большую страницу', 500);
    if (!rows.length) return;
    for (const row of rows) {
      const balance = integer(row.balance_minor, 'balance_minor');
      yield { cash: { cash_account_id: String(row.cash_account_id), balance_minor: balance.toString(), as_of: p.to } };
      if (balance < 0n) yield { issue: cashIssue({ ...row, balance_minor: balance.toString() }) };
    }
    if (rows.length < PAGE_SIZE) return;
    cursor = String(rows.at(-1).cash_account_id);
  }
}

async function* pagedAllocationIssues(tx, queryForPage, code) {
  const allocations = tx.module('payment_allocations');
  const namespace = String(tx.registry.namespaceID);
  const network = String(tx.networkId);
  let cursor = '0';

  while (true) {
    const page = queryForPage({ allocations, namespace, network, cursor });
    const rows = (await tx.query(page.sql, page.args)).rows ?? [];
    requireThat(rows.length <= PAGE_SIZE, 'REPORT_PAGE_OVERFLOW', 'Источник отчёта вернул слишком большую страницу', 500);
    if (!rows.length) return;
    for (const row of rows) yield { issue: allocationIssue(row, code) };
    if (rows.length < PAGE_SIZE) return;
    cursor = String(rows.at(-1).allocation_id);
  }
}

function reconciliationTempTable(tx, prefix) {
  tx.reconciliationGroupSequence = (tx.reconciliationGroupSequence ?? 0) + 1;
  const suffix = tx.reconciliationGroupSequence;
  return {
    table: identifier(`epilaniya_report_reconciliation_${prefix}_${suffix}`),
    index: identifier(`epilaniya_report_reconciliation_${prefix}_id_${suffix}`),
  };
}

async function materializeOverReversedAllocations(tx) {
  const allocations = tx.module('payment_allocations');
  const namespace = String(tx.registry.namespaceID);
  const network = String(tx.networkId);
  const { table, index } = reconciliationTempTable(tx, 'over_reversed');
  const args = [String(allocations.moduleID), namespace, network];
  const allocationScope = moduleScope('a', '$1', '$2', '$3');
  const childScope = moduleScope('x', '$1', '$2', '$3');
  const childReference = valueAt('x', 'reverses_id');
  const amount = valueAt('a', 'amount_minor');
  const reversed = valueAt('x', 'amount_minor');
  await tx.query(`CREATE TEMPORARY TABLE ${table} ON COMMIT DROP AS
SELECT a.id AS allocation_id
FROM ${identifier(allocations.table)} a
LEFT JOIN ${identifier(allocations.table)} x
  ON ${childScope}
 AND ${childReference}=a.id::text
WHERE ${allocationScope}
  AND ${valueAt('a', 'reverses_id')} IS NULL
GROUP BY a.id,${amount}
HAVING COALESCE(SUM(
  CASE WHEN ${reversed} ~ '^-?[0-9]+$' THEN (${reversed})::numeric ELSE 0::numeric END
),0::numeric) > CASE WHEN ${amount} ~ '^-?[0-9]+$' THEN (${amount})::numeric ELSE 0::numeric END`, args);
  await tx.query(`CREATE INDEX ${index} ON ${table} (allocation_id)`);
  return table;
}

async function* allocationIssues(tx) {
  const movements = tx.module('money_movements');
  const namespace = String(tx.registry.namespaceID);
  const network = String(tx.networkId);

  yield* pagedAllocationIssues(
    tx,
    ({ allocations, cursor }) => {
      const args = [
        String(allocations.moduleID),
        namespace,
        network,
        String(movements.moduleID),
        cursor,
        PAGE_SIZE,
      ];
      const allocationScope = moduleScope('a', '$1', '$2', '$3');
      const movementScope = moduleScope('m', '$4', '$2', '$3');
      const movementReference = valueAt('a', 'money_movement_id');
      return {
        sql: `SELECT a.id::text AS allocation_id
FROM ${identifier(allocations.table)} a
WHERE ${allocationScope}
  AND a.id>$5::bigint
  AND NOT EXISTS (
    SELECT 1
    FROM ${identifier(movements.table)} m
    WHERE ${movementScope}
      AND ${valueAt('m', 'state')}='posted'
      AND m.id=CASE WHEN (${movementReference}) ~ '^[0-9]+$' THEN (${movementReference})::numeric END
  )
ORDER BY a.id ASC
LIMIT $6::integer`,
        args,
      };
    },
    'ALLOCATION_WITHOUT_POSTED_PAYMENT',
  );

  yield* pagedAllocationIssues(
    tx,
    ({ allocations, cursor }) => {
      const args = [String(allocations.moduleID), namespace, network, String(movements.moduleID), cursor, PAGE_SIZE];
      const movementReference = valueAt('a', 'money_movement_id');
      return {
        sql: `SELECT a.id::text AS allocation_id
FROM ${identifier(allocations.table)} a
JOIN ${identifier(movements.table)} m
  ON ${moduleScope('m', '$4', '$2', '$3')}
 AND m.id=CASE WHEN (${movementReference}) ~ '^[0-9]+$' THEN (${movementReference})::numeric END
WHERE ${moduleScope('a', '$1', '$2', '$3')}
  AND a.id>$5::bigint
  AND ${valueAt('m', 'state')}='posted'
  AND ${valueAt('m', 'affects_client_balance')}='false'
ORDER BY a.id ASC
LIMIT $6::integer`,
        args,
      };
    },
    CLIENT_BALANCE_ALLOCATION_ERROR,
  );

  yield* pagedAllocationIssues(
    tx,
    ({ allocations, cursor }) => {
      const args = [String(allocations.moduleID), namespace, network, cursor, PAGE_SIZE];
      const allocationScope = moduleScope('a', '$1', '$2', '$3');
      const originalScope = moduleScope('o', '$1', '$2', '$3');
      const originalReference = valueAt('a', 'reverses_id');
      return {
        sql: `SELECT a.id::text AS allocation_id
FROM ${identifier(allocations.table)} a
LEFT JOIN ${identifier(allocations.table)} o
  ON ${originalScope}
 AND o.id=CASE WHEN (${originalReference}) ~ '^[0-9]+$' THEN (${originalReference})::numeric END
WHERE ${allocationScope}
  AND a.id>$4::bigint
  AND ${originalReference} IS NOT NULL
  AND (
    o.id IS NULL
    OR ${valueAt('o', 'receivable_id')} IS DISTINCT FROM ${valueAt('a', 'receivable_id')}
    OR ${valueAt('o', 'money_movement_id')} IS DISTINCT FROM ${valueAt('a', 'money_movement_id')}
  )
ORDER BY a.id ASC
LIMIT $5::integer`,
        args,
      };
    },
    'ALLOCATION_REVERSAL_SOURCE_MISMATCH',
  );

  const overReversedTable = await materializeOverReversedAllocations(tx);
  yield* pagedAllocationIssues(
    tx,
    ({ cursor }) => ({
      sql: `SELECT allocation_id::text AS allocation_id
FROM ${overReversedTable}
WHERE allocation_id>$1::bigint
ORDER BY ${overReversedTable}.allocation_id ASC
LIMIT $2::integer`,
      args: [cursor, PAGE_SIZE],
    }),
    'ALLOCATION_OVER_REVERSED',
  );
}

async function materializeMoneyAllocationIssues(tx, branches) {
  const movements = tx.module('money_movements');
  const allocations = tx.module('payment_allocations');
  const namespace = String(tx.registry.namespaceID);
  const network = String(tx.networkId);
  const { table, index } = reconciliationTempTable(tx, 'overallocated');
  const args = [String(movements.moduleID), namespace, network, String(allocations.moduleID)];
  const param = value => {
    args.push(value);
    return `$${args.length}`;
  };
  const branch = branches == null ? '' : ` AND ${valueAt('m', 'cash_branch_id')}=ANY(${param(branches)}::text[])`;
  const movementScope = moduleScope('m', '$1', '$2', '$3');
  const allocationScope = moduleScope('a', '$4', '$2', '$3');
  const amount = valueAt('m', 'amount_minor');
  const allocated = valueAt('a', 'amount_minor');
  await tx.query(`CREATE TEMPORARY TABLE ${table} ON COMMIT DROP AS
SELECT m.id AS movement_id,
       ${valueAt('m', 'client_id')} AS client_id,
       ${amount} AS amount_minor,
       COALESCE(SUM(CASE WHEN ${allocated} ~ '^-?[0-9]+$' THEN (${allocated})::numeric ELSE 0::numeric END),0::numeric)::text AS allocated_minor
FROM ${identifier(movements.table)} m
LEFT JOIN ${identifier(allocations.table)} a
  ON ${allocationScope}
 AND ${valueAt('a', 'reverses_id')} IS NULL
 AND ${valueAt('a', 'money_movement_id')}=m.id::text
WHERE ${movementScope}
  AND ${valueAt('m', 'state')}='posted'
  AND ${valueAt('m', 'kind')}='receipt'${branch}
GROUP BY m.id,${valueAt('m', 'client_id')},${amount}
HAVING COALESCE(SUM(CASE WHEN ${allocated} ~ '^-?[0-9]+$' THEN (${allocated})::numeric ELSE 0::numeric END),0::numeric) > CASE WHEN ${amount} ~ '^-?[0-9]+$' THEN (${amount})::numeric ELSE 0::numeric END
`, args);
  await tx.query(`CREATE INDEX ${index} ON ${table} (movement_id)`);
  return table;
}

async function* moneyAllocationIssues(tx, branches) {
  const table = await materializeMoneyAllocationIssues(tx, branches);
  let cursor = '0';

  while (true) {
    const sql = `SELECT movement_id::text AS movement_id,
       client_id,
       amount_minor::text AS amount_minor,
       allocated_minor::text AS allocated_minor
FROM ${table}
WHERE movement_id>$1::bigint
ORDER BY ${table}.movement_id ASC
LIMIT $2::integer`;
    const rows = (await tx.query(sql, [cursor, PAGE_SIZE])).rows ?? [];
    requireThat(rows.length <= PAGE_SIZE, 'REPORT_PAGE_OVERFLOW', 'Источник отчёта вернул слишком большую страницу', 500);
    if (!rows.length) return;
    for (const row of rows) yield { issue: moneyAllocationIssue(row) };
    if (rows.length < PAGE_SIZE) return;
    cursor = String(rows.at(-1).movement_id);
  }
}

async function materializeAttributionGroups(tx, branches) {
  const entries = tx.module('attribution_entries');
  const namespace = String(tx.registry.namespaceID);
  const network = String(tx.networkId);
  tx.reconciliationGroupSequence = (tx.reconciliationGroupSequence ?? 0) + 1;
  const tableName = `epilaniya_report_reconciliation_groups_${tx.reconciliationGroupSequence}`;
  const table = identifier(tableName);
  const index = identifier(`epilaniya_report_reconciliation_group_key_${tx.reconciliationGroupSequence}`);
  await tx.query(`CREATE TEMPORARY TABLE ${table} (
 calculation_run_id text NOT NULL,
 policy_id text NOT NULL,
 source_entity text NOT NULL,
 source_record_id text NOT NULL,
 entry_id bigint NOT NULL,
 weight_bps numeric NOT NULL,
 amount_minor numeric NOT NULL,
 client_id text
) ON COMMIT DROP`);

  const args = [String(entries.moduleID), namespace, network];
  const param = value => {
    args.push(value);
    return `$${args.length}`;
  };
  const entryScope = moduleScope('e', '$1', '$2', '$3');
  const branch = branchScope('e', branches, param);
  const runId = valueAt('e', 'calculation_run_id');
  const policyId = valueAt('e', 'policy_id');
  const sourceEntity = valueAt('e', 'source_entity');
  const sourceRecordId = valueAt('e', 'source_record_id');
  const firstEntry = identifier(entries.table);
  await tx.query(`WITH grouped AS (
 SELECT ${runId} AS calculation_run_id,
        ${policyId} AS policy_id,
        ${sourceEntity} AS source_entity,
        ${sourceRecordId} AS source_record_id,
        MIN(e.id) AS entry_id,
        SUM(COALESCE(NULLIF(${valueAt('e', 'weight_bps')},''),'0')::numeric) AS weight_bps,
        SUM(COALESCE(NULLIF(${valueAt('e', 'amount_minor')},''),'0')::numeric) AS amount_minor
 FROM ${firstEntry} e
 WHERE ${entryScope}${branch}
 GROUP BY ${runId},${policyId},${sourceEntity},${sourceRecordId}
)
INSERT INTO ${table} (calculation_run_id,policy_id,source_entity,source_record_id,entry_id,weight_bps,amount_minor,client_id)
SELECT g.calculation_run_id,g.policy_id,g.source_entity,g.source_record_id,g.entry_id,g.weight_bps,g.amount_minor,
       ${valueAt('e', 'client_id')}
FROM grouped g
JOIN ${firstEntry} e
 ON ${moduleScope('e', '$1', '$2', '$3')}
 AND e.id=g.entry_id` , args);
  await tx.query(`CREATE INDEX ${index} ON ${table} (calculation_run_id,policy_id,source_entity,source_record_id)`);
  return table;
}

function attributionPageQuery(tx, table, cursor) {
  const runs = tx.module('calculation_runs');
  const namespace = String(tx.registry.namespaceID);
  const network = String(tx.networkId);
  const args = [network, String(runs.moduleID), namespace];
  const param = value => {
    args.push(value);
    return `$${args.length}`;
  };
  const predicates = ['TRUE'];
  if (cursor) {
    const cursorParams = [cursor.calculation_run_id, cursor.policy_id, cursor.source_entity, cursor.source_record_id]
      .map(value => `${param(String(value))}::text`);
    predicates.push(`(g.calculation_run_id,g.policy_id,g.source_entity,g.source_record_id)>(${cursorParams.join(',')})`);
  }
  const limit = pageParam(param);
  const traceRun = identifier(runs.table);
  const traceRows = `
LEFT JOIN epilaniya_report_trace trace
 ON trace.network_id=$1::bigint
 AND trace.run_id=g.calculation_run_id::bigint
 AND trace.policy_id=g.policy_id::bigint
 AND trace.source_entity=g.source_entity
 AND trace.source_record_id=g.source_record_id::bigint
LEFT JOIN ${traceRun} run
 ON ${moduleScope('run', '$2', '$3', '$1::text')}
 AND run.id=CASE WHEN g.calculation_run_id ~ '^[0-9]+$' THEN g.calculation_run_id::numeric END
LEFT JOIN LATERAL (
 SELECT item->>'amount_minor' AS legacy_amount_minor
 FROM jsonb_array_elements(
   COALESCE((NULLIF(run."values"->'result_summary_json'->>0,'')::jsonb)->'trace','[]'::jsonb)
 ) item
 WHERE item->>'policy_id'=g.policy_id
   AND item->>'fact'=g.source_entity||':'||g.source_record_id
 LIMIT 1
) legacy ON TRUE`;
  const sql = `SELECT g.calculation_run_id,g.policy_id,g.source_entity,g.source_record_id,
       g.entry_id::text AS entry_id,g.weight_bps::text,g.amount_minor::text,g.client_id,
       COALESCE(trace.payload->>'amount_minor',legacy.legacy_amount_minor) AS expected_amount_minor
FROM ${table} g
${traceRows}
WHERE ${predicates.join(' AND ')}
ORDER BY g.calculation_run_id,g.policy_id,g.source_entity,g.source_record_id
LIMIT ${limit}::integer`;
  return { sql, args };
}

async function* attributionGroups(tx, p, branches) {
  const table = await materializeAttributionGroups(tx, branches);
  let cursor = null;
  while (true) {
    const page = attributionPageQuery(tx, table, cursor);
    const rows = (await tx.query(page.sql, page.args)).rows ?? [];
    requireThat(rows.length <= PAGE_SIZE, 'REPORT_PAGE_OVERFLOW', 'Источник отчёта вернул слишком большую страницу', 500);
    if (!rows.length) return;
    for (const row of rows) {
      const actual = integer(row.amount_minor, 'amount_minor');
      const weight = integer(row.weight_bps, 'weight_bps');
      if (weight !== 10000n) yield { issue: issue(row, 'ATTRIBUTION_WEIGHTS_MISMATCH', { weight_bps: weight.toString() }) };
      let expected;
      if (row.expected_amount_minor != null) expected = integer(row.expected_amount_minor, 'amount_minor');
      if (row.expected_amount_minor == null || expected !== actual) {
        yield {
          issue: issue(row, 'ATTRIBUTION_SOURCE_TOTAL_MISMATCH', {
            expected: row.expected_amount_minor == null ? undefined : String(row.expected_amount_minor),
            actual: actual.toString(),
          }),
        };
      }
    }
    if (rows.length < PAGE_SIZE) return;
    const last = rows.at(-1);
    cursor = {
      calculation_run_id: String(last.calculation_run_id),
      policy_id: String(last.policy_id),
      source_entity: String(last.source_entity),
      source_record_id: String(last.source_record_id),
    };
  }
}

/**
 * Stream the cross-client reconciliation groups without materialising source
 * movements, attribution entries, or calculation runs in JavaScript.
 */
export async function* reconcileReportGroups(tx, p, branches) {
  requirePeriod(p);
  requireBranches(branches);
  yield* cashGroups(tx, p, branches);
  yield* allocationIssues(tx);
  yield* moneyAllocationIssues(tx, branches);
  yield* attributionGroups(tx, p, branches);
}

export { PAGE_SIZE as REPORT_RECONCILIATION_PAGE_SIZE };
