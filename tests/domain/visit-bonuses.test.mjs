import { publishBonusPolicy } from '../../modules/domain/finance/bonus-policy-publish.mjs';
import { bonusLotExpiry, outstandingBonusLots } from '../../modules/domain/finance/bonus-expiry.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { bonusAccrualAmount, bonusRedemptionLimit, readBonusAllocations,
  readVisitBonuses, refreshVisitBonusAccrual, restoreBonusAllocations, settleVisitBonus } from '../../modules/domain/visits/visit-bonuses.mjs';

const program = { sourceProgramId: '68684', basis: 'paid_eligible_services', lotExpiresAfterMonths: 6,
  tiers: [{ minimumPaidMinor: '100', rateBps: 400 }, { minimumPaidMinor: '300000', rateBps: 800 }] };
const pgUrl = process.env.EPILANIYA_SYNTHETIC_BONUS_IMPORT_PG_URL;

test('bonus tiers and redemption caps use exact minor units and eligible sale lines', () => {
  assert.equal(bonusAccrualAmount(program, '99'), 0n);
  assert.equal(bonusAccrualAmount(program, '100'), 4n);
  assert.equal(bonusAccrualAmount(program, '299999'), 12000n);
  assert.equal(bonusAccrualAmount(program, '300000'), 24000n);
  const policy = { redemption_services: 'all', redemption_goods: 'selected', redemption_max_bps: 5000 };
  const service = { kind: 'service', priceMinor: '1000', outstandingMinor: '900' };
  const goods = { kind: 'retail', priceMinor: '5000', outstandingMinor: '5000' };
  assert.deepEqual(bonusRedemptionLimit(policy, 5000n, [service, goods], 200n),
    { allowed: [service], maximum: 300n });
  assert.equal(bonusRedemptionLimit(policy, -1n, [service]).maximum, 0n);
  const allowedRetail = { ...goods, catalogId: '101' };
  const allowedPackage = { ...goods, kind: 'package', catalogId: '102' };
  const selected = { ...policy, redemption_catalog: { retail: ['101'], package: ['102'] } };
  assert.deepEqual(bonusRedemptionLimit(selected, 20000n, [
    service, allowedRetail, allowedPackage, { ...goods, catalogId: '102' }, { ...goods, kind: 'certificate', catalogId: '101' },
  ]), { allowed: [service, allowedRetail, allowedPackage], maximum: 5500n });
});

test('real PostgreSQL ledger records bonus coverage and exact refund without writing cash', { skip: !pgUrl }, async () => {
  const url = new URL(pgUrl);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname === '/synthetic_import');
  const sql = new pg.Client({ connectionString: pgUrl });
  await sql.connect();
  const row = (recordID, fields) => ({ recordID, network_id: '1', ...fields });
  const visit = row('30', { client_id: '2', branch_id: '3' });
  const sale = row('31', { client_id: '2', branch_id: '3', visit_id: '30', state: 'posted' });
  const service = row('32', { kind: 'service', sale_id: '31' });
  let due = row('33', { client_id: '2', origin_branch_id: '3', sale_item_id: '32', revision: 1,
    amount_minor: '320000', cancelled_minor: '0', allocated_minor: '0', outstanding_minor: '320000' });
  let cashLegs = [];
  const actor = { id: '4', networkId: '1', branches: ['3'], allowedActions: ['WF-08', 'WF-09'] };
  const tx = {
    networkId: '1', operationId: '5',
    query: (text, args) => sql.query(text, args),
    async lock(key) { await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [key]); },
    async audit() {},
    async get(handle, id) {
      const record = { clients: row('2', { active: true }), branches: row('3', { active: true }), sales: sale,
        money_movements: row('34', { kind: 'receipt', client_id: '2', visit_id: '30', state: 'posted', cash_branch_id: '3' }) }[handle];
      assert.equal(record?.recordID, id);
      return record;
    },
    async list(handle) {
      return { sales: [sale], sale_items: [service], receivables: [due],
        money_movements: [row('34', { cash_branch_id: '3' })], payment_allocations: cashLegs }[handle] ?? [];
    },
    async update(handle, id, values, options) {
      assert.equal(handle, 'receivables');
      assert.equal(id, due.recordID);
      assert.equal(options.expectedRevision, due.revision);
      due = { ...due, ...values, revision: due.revision + 1 };
      return due;
    },
  };
  try {
    await sql.query('BEGIN');
    await sql.query("SELECT pg_advisory_xact_lock(hashtextextended('synthetic_bonus_finance_ddl',0))");
    for (const file of ['0009_client_bonus_ledger', '0010_client_bonus_card_policy', '0011_client_bonus_allocations']) {
      await sql.query(await readFile(new URL(`../../migrations/domain/${file}.sql`, import.meta.url), 'utf8'));
    }
    const owner = { ...actor, roles: ['owner'], access: { allBranches: true }, allowedActions: ['WF-24'] };
    const setup = { networkId: '1', mode: 'bonus_policy', stage: 'preview', sourceProofSha256: 'a'.repeat(64),
      policies: [{ network_id: '1', card_type_id: '35906', version: 1, name: 'Бонусный счёт',
        source_system: 'yclients', source_tenant: '624783', source_type_id: '35906', effective_at: '2024-01-01T00:00:00Z',
        enabled: true, branch_ids: ['3'], auto_issue: true, card_inactive_days: null,
        redemption_services: 'all', redemption_goods: 'none', redemption_catalog: {},
        redemption_max_bps: 10000, accrual_program: program }],
    };
    const preview = await publishBonusPolicy(tx, owner, setup);
    assert.equal((await sql.query('SELECT count(*)::int AS n FROM epilaniya_client_bonus_card_policy')).rows[0].n, 0);
    await assert.rejects(publishBonusPolicy(tx, owner, { ...setup, stage: 'publish', previewHash: '0'.repeat(64) }),
      { code: 'BONUS_POLICY_PREVIEW_CHANGED' });
    await publishBonusPolicy(tx, owner, { ...setup, stage: 'publish', previewHash: preview.previewHash });
    await sql.query(`INSERT INTO epilaniya_client_bonus_cards
      (id,network_id,client_id,type,name,status,source_system,source_tenant,source_card_id,source_card_type_id)
      VALUES (20,1,2,'bonus','Бонусный счёт','active','yclients','624783','21','35906')`);
    await sql.query(`INSERT INTO epilaniya_client_bonus_entries
      (network_id,card_id,kind,amount_minor,effective_at,source_system,source_tenant,source_reference)
      VALUES (1,20,'opening',50000,'2024-01-01','yclients','624783','opening:21')`);
    const guard = { guardPostingDate: async (_tx, _at, branch) => assert.equal(branch, '3') };
    const before = await readVisitBonuses(tx, actor, visit, { hasSale: true });
    assert.equal(before.bonusCards[0].maximumMinor, '50000');
    await assert.rejects(settleVisitBonus(tx, actor, visit, { cardId: '20', amountMinor: '50001' }, guard),
      { code: 'VISIT_BONUS_AMOUNT_EXCESS' });
    const spent = await settleVisitBonus(tx, actor, visit, { cardId: '20', amountMinor: '20000' }, guard);
    assert.equal(spent.amountMinor, '20000');
    assert.equal(due.bonus_covered_minor, '20000');
    assert.equal(due.outstanding_minor, '300000');
    tx.operationId = '6';
    cashLegs = [row('35', { amount_minor: '300000', money_movement_id: '34', receivable_id: '33' })];
    await refreshVisitBonusAccrual(tx, actor, visit);
    const [original] = await readBonusAllocations(tx, { saleId: '31' });
    assert.equal(original.entry_id, spent.entryId);
    tx.operationId = '7';
    await restoreBonusAllocations(tx, actor, [{ original, amount: 20000n }], '36');
    cashLegs.push(row('37', { amount_minor: '300000', money_movement_id: '34', receivable_id: '33', reverses_id: '35' }));
    await refreshVisitBonusAccrual(tx, actor, visit);
    const after = await readVisitBonuses(tx, actor, visit, { hasSale: true });
    assert.equal(after.bonusPayments[0].amountMinor, '20000');
    assert.equal(after.bonusPayments[0].restoredMinor, '20000');
    assert.equal(after.bonusCards[0].balanceMinor, '50000');
    const amounts = (await sql.query('SELECT kind, amount_minor::text FROM epilaniya_client_bonus_entries ORDER BY id')).rows;
    assert.deepEqual(amounts.map(row => [row.kind, row.amount_minor]),
      [['opening', '50000'], ['debit', '-20000'], ['credit', '24000'], ['reversal', '20000'], ['reversal', '-24000']]);
  } finally {
    await sql.query('ROLLBACK');
    await sql.end();
  }
});

test('expiry applies to remaining native accruals, with month-end rounding and no fabricated import dates', () => {
  assert.equal(bonusLotExpiry('2024-08-31T10:00:00Z', 6), '2025-02-28T10:00:00.000Z');
  const entry = (id, amount_minor, source_type, source_payload = {}) =>
    ({ id, amount_minor, source_type, source_payload, source_system: 'crm', effective_at: '2024-08-31T10:00:00Z' });
  const history = [
    { ...entry('1', '100', 'accrual', { program }), source_system: 'yclients' },
    entry('2', '200', 'accrual', { program }),
    entry('3', '-70', 'redemption'),
  ];
  const now = Date.parse('2025-03-01T00:00:00Z');
  assert.deepEqual(outstandingBonusLots(history, now),
    [{ id: '2', amount: 130n, expiresAt: '2025-02-28T10:00:00.000Z' }]);
  history.push(entry('4', '-130', 'lot-expiry:2', { creditEntryId: '2' }));
  assert.deepEqual(outstandingBonusLots(history, now), []);
});
