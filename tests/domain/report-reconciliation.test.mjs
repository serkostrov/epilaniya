import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { reconcileFacts } from '../../modules/domain/reporting/reporting.mjs';
import { reconcileReportGroups } from '../../modules/domain/reporting/report-reconciliation.mjs';
import { ensureReportStorage } from '../../modules/domain/reporting/report-storage.mjs';
import { definitions, ROOT } from '../../modules/domain/config.mjs';
import { readReportRows } from '../../modules/domain/reporting/report-source.mjs';

const period = {
  from: '2026-09-01',
  to: '2026-09-30',
  start: '2026-09-01T00:00:00.000Z',
  end: '2026-10-01T00:00:00.000Z',
};

const handles = [
  'cash_accounts',
  'money_movements',
  'receivables',
  'payment_allocations',
  'sales',
  'sale_items',
  'client_product_units',
  'client_products',
  'product_movements',
  'attribution_entries',
  'calculation_runs',
  'integration_events',
];

function registry() {
  return {
    namespaceID: '77',
    modules: Object.fromEntries(
      Object.keys(definitions).map((handle, index) => [
        handle,
        { moduleID: String(index + 1000), table: `report_reconciliation_${handle}` },
      ]),
    ),
  };
}

class FakeQueryTx {
  constructor({ cashPages = [], attributionPages = [], nonBalanceAllocationPages = [] } = {}) {
    this.registry = registry();
    this.networkId = '10';
    this.cashPages = [...cashPages];
    this.attributionPages = [...attributionPages];
    this.nonBalanceAllocationPages = [...nonBalanceAllocationPages];
    this.queries = [];
  }

  module(handle) {
    return { definition: definitions[handle], ...this.registry.modules[handle] };
  }

  async query(sql, args) {
    this.queries.push({ sql, args });
    if (sql.includes('WITH account_page')) return { rows: this.cashPages.shift() ?? [] };
    if (sql.includes('SELECT a.id::text AS allocation_id')) return { rows: sql.includes("->'affects_client_balance'->>0='false'") ? this.nonBalanceAllocationPages.shift() ?? [] : [] };
    if (sql.includes('SELECT allocation_id::text AS allocation_id')) return { rows: [] };
    if (sql.includes('SELECT m.id::text AS movement_id')) return { rows: [] };
    if (sql.includes('SELECT movement_id::text AS movement_id')) return { rows: [] };
    if (sql.includes('CREATE TEMPORARY TABLE')) return { rows: [] };
    if (sql.includes('CREATE INDEX')) return { rows: [] };
    if (sql.includes('INSERT INTO "epilaniya_report_reconciliation_groups_')) return { rows: [] };
    if (sql.includes('FROM "epilaniya_report_reconciliation_groups_')) return { rows: this.attributionPages.shift() ?? [] };
    throw new Error(`Unexpected reconciliation query: ${sql}`);
  }
}

async function collect(tx, p = period, branches = ['20']) {
  const result = [];
  for await (const item of reconcileReportGroups(tx, p, branches)) result.push(item);
  return result;
}

test('reconciliation streams bounded cash and attribution groups with legacy-compatible issues', async () => {
  const tx = new FakeQueryTx({
    cashPages: [[{ cash_account_id: '11', balance_minor: '-7' }]],
    attributionPages: [[{
      calculation_run_id: '301',
      policy_id: '401',
      source_entity: 'sales',
      source_record_id: '501',
      entry_id: '601',
      client_id: '701',
      weight_bps: '9000',
      amount_minor: '10',
      expected_amount_minor: '8',
    }]],
  });

  const result = await collect(tx);
  assert.deepEqual(result, [
    { cash: { cash_account_id: '11', balance_minor: '-7', as_of: period.to } },
    { issue: { code: 'NEGATIVE_CASH_BALANCE', entity: 'cash_accounts', id: '11', client_id: undefined, balance_minor: '-7' } },
    { issue: { code: 'ATTRIBUTION_WEIGHTS_MISMATCH', entity: 'attribution_entries', id: '601', client_id: '701', weight_bps: '9000' } },
    { issue: { code: 'ATTRIBUTION_SOURCE_TOTAL_MISMATCH', entity: 'attribution_entries', id: '601', client_id: '701', expected: '8', actual: '10' } },
  ]);

  assert.equal(tx.queries.length, 14);
  const pageQueries = tx.queries.filter(({ sql }) => sql.includes('WITH account_page') || sql.includes('FROM "epilaniya_report_reconciliation_groups_'));
  assert.ok(pageQueries.every(({ sql }) => /LIMIT \$\d+::integer/.test(sql)));
  assert.ok(tx.queries.every(({ sql }) => !/SELECT \*|OFFSET\s/i.test(sql)));
  // ORDER BY must resolve the numeric table column, not the text output alias:
  // lexical order would put 10 before 9 and skip issues at a page boundary.
  for (const field of ['allocation_id', 'movement_id']) {
    const page = tx.queries.find(({sql}) => sql.startsWith(`SELECT ${field}::text`));
    assert.ok(page);
    assert.match(page.sql, new RegExp(`ORDER BY "[^"]+"\\.${field} ASC`));
  }
  assert.match(tx.queries[0].sql, /m\."values"->'kind'->>0='posted'|m\."values"->'state'->>0='posted'/);
  const groupedInsert = tx.queries.find(({ sql }) => sql.includes('INSERT INTO "epilaniya_report_reconciliation_groups_'));
  const attributionPage = tx.queries.find(({ sql }) => sql.includes('FROM "epilaniya_report_reconciliation_groups_'));
  assert.match(groupedInsert.sql, /GROUP BY/);
  assert.match(attributionPage.sql, /epilaniya_report_trace/);
  assert.match(attributionPage.sql, /ORDER BY g\.calculation_run_id/);
  assert.ok(tx.queries.some(({ args }) => args.some(value => Array.isArray(value) && value[0] === '20')));
});

test('cash-only allocation issues use scoped keyset pages without narrowing cash facts', async () => {
  const tx = new FakeQueryTx({
    nonBalanceAllocationPages: [
      Array.from({ length: 500 }, (_, index) => ({ allocation_id: String(index + 1) })),
      [{ allocation_id: '501' }],
    ],
  });
  const result = await collect(tx, period, null);
  assert.equal(result.length, 501);
  assert.ok(result.every(({ issue }) => issue.code === 'ALLOCATION_WITHOUT_CLIENT_BALANCE' && issue.entity === 'payment_allocations'));
  assert.equal(result.at(-1).issue.id, '501');
  const pages = tx.queries.filter(({ sql }) => sql.includes("->'affects_client_balance'->>0='false'"));
  assert.equal(pages.length, 2);
  assert.deepEqual(pages[0].args, [tx.module('payment_allocations').moduleID, '77', '10', tx.module('money_movements').moduleID, '0', 500]);
  assert.equal(pages[1].args[4], '500');
  assert.match(pages[0].sql, /a\.rel_module=\$1.*a\.rel_namespace=\$2.*a\.deleted_at IS NULL/s);
  assert.match(pages[0].sql, /m\.rel_module=\$4.*m\.rel_namespace=\$2.*m\.deleted_at IS NULL/s);
  assert.match(pages[0].sql, /a\."values"->'network_id'->>0=\$3/);
  assert.match(pages[0].sql, /m\."values"->'network_id'->>0=\$3/);
  assert.match(pages[0].sql, /a\.id>\$5::bigint/);
  assert.match(pages[0].sql, /ORDER BY a\.id ASC\s+LIMIT \$6::integer/);
  assert.doesNotMatch(tx.queries.find(({ sql }) => sql.includes('WITH account_page')).sql, /affects_client_balance/);
});

test('cash groups use keyset pages capped at 500 rows', async () => {
  const tx = new FakeQueryTx({
    cashPages: [
      Array.from({ length: 500 }, (_, index) => ({ cash_account_id: String(index + 1), balance_minor: '0' })),
      [{ cash_account_id: '501', balance_minor: '0' }],
    ],
    attributionPages: [[]],
  });
  const result = await collect(tx, period, null);
  assert.equal(result.length, 501);
  assert.equal(tx.queries.length, 15);
  assert.equal(tx.queries[1].args[5], '500');
  assert.match(tx.queries[0].sql, /a\.id>\$6::bigint/);
});

test('valid grouped totals produce no issue and page overflow fails closed', async () => {
  const valid = new FakeQueryTx({
    cashPages: [[{ cash_account_id: '11', balance_minor: '0' }]],
    attributionPages: [[{
      calculation_run_id: '301',
      policy_id: '401',
      source_entity: 'sales',
      source_record_id: '501',
      entry_id: '601',
      client_id: null,
      weight_bps: '10000',
      amount_minor: '10',
      expected_amount_minor: '10',
    }]],
  });
  assert.deepEqual(await collect(valid, period, null), [
    { cash: { cash_account_id: '11', balance_minor: '0', as_of: period.to } },
  ]);
  assert.equal(valid.queries.length, 14);
  assert.doesNotMatch(valid.queries[0].sql, /ANY\(\$\d+::text\[\]\)/);

  const overflow = new FakeQueryTx({ cashPages: [Array.from({ length: 501 }, (_, index) => ({ cash_account_id: String(index + 1), balance_minor: '0' }))] });
  await assert.rejects(collect(overflow), error => error.code === 'REPORT_PAGE_OVERFLOW');
});

const live = process.env.EPILANIYA_LIVE_REPORTING === '1' || process.env.EPILANIYA_LIVE_TESTS === '1';

test('live TEST reconciliation groups match reconcileFacts on existing data inside rollback', { skip: !live }, async () => {
  const fixture = JSON.parse(fs.readFileSync(`${ROOT}/.runtime/test-fixture.json`, 'utf8'));
  const { Database } = await import('../../modules/domain/store.mjs');
  const db = new Database();
  const rollback = new Error('intentional reconciliation test rollback');
  try {
    await assert.rejects(
      db.transaction(async tx => {
        await ensureReportStorage(tx);
        const data = {};
        for (const handle of handles) data[handle] = await readReportRows(tx, handle);
        const expected = reconcileFacts(data, period, null);
        const persistedCandidate = data.attribution_entries
          .map(entry => ({
            entry,
            trace: data.calculation_runs
              .find(run => run.recordID === entry.calculation_run_id)
              ?.result_summary_json?.trace
              ?.find(trace => trace.policy_id === entry.policy_id && trace.fact === `${entry.source_entity}:${entry.source_record_id}`),
          }))
          .find(candidate => candidate.trace);
        assert.ok(persistedCandidate, 'fixture must contain a legacy attribution trace');
        await tx.query(
          `INSERT INTO epilaniya_report_trace(network_id,run_id,policy_id,source_entity,source_record_id,payload) VALUES($1,$2,$3,$4,$5,$6::jsonb)`,
          [
            fixture.networkId,
            persistedCandidate.entry.calculation_run_id,
            persistedCandidate.entry.policy_id,
            persistedCandidate.entry.source_entity,
            persistedCandidate.entry.source_record_id,
            JSON.stringify({
              amount_minor: String(persistedCandidate.trace.amount_minor),
              fact: persistedCandidate.trace.fact,
              policy_id: persistedCandidate.trace.policy_id,
            }),
          ],
        );
        const actual = [];
        for await (const item of reconcileReportGroups(tx, period, null)) actual.push(item);
        const expectedIssues = expected.issues.filter(issue => [
          'NEGATIVE_CASH_BALANCE',
          'ATTRIBUTION_WEIGHTS_MISMATCH',
          'ATTRIBUTION_SOURCE_TOTAL_MISMATCH',
        ].includes(issue.code));
        assert.deepEqual(actual.filter(item => item.cash).map(item => item.cash), expected.cash_balances);
        assert.deepEqual(actual.filter(item => item.issue).map(item => item.issue), expectedIssues);
        throw rollback;
      }, { actorId: fixture.adminId, networkId: fixture.networkId }),
      error => error === rollback,
    );
  } finally {
    await db.close();
  }
});

test('live TEST scoped branch cash groups include cross-branch incoming transfers and net same-account transfers', { skip: !live }, async () => {
  const fixture = JSON.parse(fs.readFileSync(`${ROOT}/.runtime/test-fixture.json`, 'utf8'));
  const { Database } = await import('../../modules/domain/store.mjs');
  const db = new Database();
  const rollback = new Error('intentional scoped cash reconciliation test rollback');
  const scopedPeriod = {
    from: '2080-01-01',
    to: '2080-01-31',
    start: '2080-01-01T00:00:00.000Z',
    end: '2080-02-01T00:00:00.000Z',
  };
  try {
    await assert.rejects(
      db.transaction(async tx => {
        const template = (await tx.list('money_movements', { where: { state: 'posted' }, limit: 1 }))[0];
        assert.ok(template?.category_id && template?.operation_id, 'TEST fixture must contain a posted movement template');
        const accountA = await tx.create('cash_accounts', {
          code: `TEST_RECON_A_${randomUUID()}`,
          name: 'TEST reconciliation branch A',
          branch_id: fixture.branchA,
          kind: 'cash',
          currency: 'RUB',
          opening_balance_minor: '100',
          opening_balance_at: '2080-01-01T00:00:00.000Z',
          active: true,
        });
        const accountB = await tx.create('cash_accounts', {
          code: `TEST_RECON_B_${randomUUID()}`,
          name: 'TEST reconciliation branch B',
          branch_id: fixture.branchB,
          kind: 'cash',
          currency: 'RUB',
          opening_balance_minor: '200',
          opening_balance_at: '2080-01-01T00:00:00.000Z',
          active: true,
        });
        const createTransfer = (cashAccountId, destinationAccountId, branchId, amountMinor, occurredAt) => tx.create('money_movements', {
          kind: 'transfer',
          cash_account_id: cashAccountId,
          destination_account_id: destinationAccountId,
          cash_branch_id: branchId,
          category_id: template.category_id,
          amount_minor: amountMinor,
          occurred_at: occurredAt,
          posted_at: occurredAt,
          state: 'posted',
          operation_id: template.operation_id,
        });
        await createTransfer(accountB.recordID, accountA.recordID, fixture.branchB, '30', '2080-01-02T00:00:00.000Z');
        await createTransfer(accountA.recordID, accountB.recordID, fixture.branchA, '10', '2080-01-03T00:00:00.000Z');
        await createTransfer(accountA.recordID, accountA.recordID, fixture.branchA, '7', '2080-01-04T00:00:00.000Z');

        const actual = [];
        for await (const item of reconcileReportGroups(tx, scopedPeriod, [fixture.branchA])) actual.push(item);
        const branchACash = actual.filter(item => item.cash);
        assert.deepEqual(branchACash.find(item => item.cash.cash_account_id === accountA.recordID), {
          cash: { cash_account_id: accountA.recordID, balance_minor: '120', as_of: scopedPeriod.to },
        });
        assert.equal(branchACash.some(item => item.cash.cash_account_id === accountB.recordID), false);
        throw rollback;
      }, { actorId: fixture.adminId, networkId: fixture.networkId }),
      error => error === rollback,
    );
  } finally {
    await db.close();
  }
});
