import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { exportClientBonusLedger, parseClientBonusExportQuery } from '../../modules/domain/finance/client-bonus-export.mjs';

const range = 'networkId=1&from=2026-03-03&to=2026-04-03';
const query = (extra = '') => parseClientBonusExportQuery(new URLSearchParams(range + extra));
const reader = {
  id: '90', networkId: '1', roles: ['epilaniya-administrator'],
  access: { allBranches: true, readableModules: ['clients'] },
};
const owner = { ...reader, roles: ['epilaniya-owner'], access: { allBranches: true, readableModules: [] } };

test('export dates are explicit and invalid filters cannot broaden the scope', () => {
  assert.deepEqual(query('&cardId=9223372036854775807'), {
    networkId: '1', from: '2026-03-03', to: '2026-04-03', cardId: '9223372036854775807',
  });
  for (const invalid of [
    'networkId=1', 'networkId=1&from=2026-02-29&to=2026-03-01',
    'networkId=1&from=2026-03-03&to=2026-03-03', 'networkId=1&from=2026-04-03&to=2026-03-03',
    'networkId=1&from=2026-03-03T00:00:00Z&to=2026-04-03', range + '&from=2026-03-03',
    range + '&cardId=01', range + '&cardId=9223372036854775808', range + '&branchId=12',
  ]) {
    assert.throws(() => parseClientBonusExportQuery(new URLSearchParams(invalid)),
      { code: 'CLIENT_BONUS_EXPORT_QUERY_INVALID' });
  }
});

test('export checks live network and complete branch access before querying', async () => {
  const denied = async () => assert.fail('ledger query must not run');
  const tx = { networkId: '1', query: denied };
  await assert.rejects(exportClientBonusLedger(tx, { ...reader, networkId: '2' }, query()),
    { code: 'NETWORK_FORBIDDEN', status: 403 });
  await assert.rejects(exportClientBonusLedger(tx, { ...owner, access: {} }, query()),
    { code: 'BRANCH_FORBIDDEN', status: 403 });
  await assert.rejects(exportClientBonusLedger(tx, { ...reader, access: { allBranches: true } }, query()),
    { code: 'ROLE_FORBIDDEN', status: 403 });
  const empty = { ...tx, async query() { return { rows: [] }; } };
  assert.equal((await exportClientBonusLedger(empty, owner, query())).rowCount, 0);
  assert.equal((await exportClientBonusLedger(empty, reader, query())).rowCount, 0);
});

test('export prevents formula interpretation and preserves signed minor integers', async () => {
  const tx = { networkId: '1', async query() {
    return { rows: [{
      network_id: '1', client_id: '20', card_id: '5', card_type: '  =1+1',
      card_status: 'active', source_card_id: '000123', entry_id: '9',
      source_reference: '＝SUM(1,2)', source_type: 'quote"with\r\nnewline',
      effective_at_utc: '2026-03-03T00:00:00.000001Z', branch_id: '10',
      kind: 'debit', amount_minor: '-123', reason: 'private comment', phone: '9995551234',
    }] };
  } };
  const { filename, body, rowCount } = await exportClientBonusLedger(tx, reader, query());
  assert.equal(filename, 'bonus-ledger-2026-03-03-2026-04-03.csv');
  assert.equal(rowCount, 1);
  assert.ok(body.includes("1,20,5,'  =1+1,active,,,000123,"));
  assert.ok(body.includes('2026-03-03T00:00:00.000001Z,10,debit,-123,'));
  assert.ok(body.includes('"\'＝SUM(1,2)","quote""with\r\nnewline"'));
  assert.doesNotMatch(body, /private comment|9995551234|reason|phone/);
});

test('exports reject large responses without returning a partial CSV', async () => {
  const fake = rows => ({ networkId: '1', async query() { return { rows }; } });
  await assert.rejects(exportClientBonusLedger(fake(Array(10_001).fill({})), reader, query()),
    { code: 'CLIENT_BONUS_EXPORT_TOO_LARGE', status: 413 });
  const wideRow = { source_reference: 'я'.repeat(160), source_card_id: '1'.repeat(160),
    source_card_type_id: '2'.repeat(160), source_type: 'ю'.repeat(160) };
  await assert.rejects(exportClientBonusLedger(fake(Array(3000).fill(wideRow)), reader, query()),
    { code: 'CLIENT_BONUS_EXPORT_TOO_LARGE', status: 413 });
});

const url = process.env.EPILANIYA_SYNTHETIC_PG_URL;
test('PostgreSQL export keeps UTC microseconds, filters by network/date/card, and projects only allowed IDs',
  { skip: !url }, async () => {
    const target = new URL(url);
    assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) && target.pathname === '/synthetic',
      'requires a disposable local synthetic database');
    const sql = new pg.Client({ connectionString: url });
    await sql.connect();
    try {
      await sql.query('BEGIN');
      await sql.query("SELECT pg_advisory_xact_lock(hashtext('bonus-export-synthetic-schema'))");
      const [{ relation }] = (await sql.query("SELECT to_regclass('public.epilaniya_client_bonus_cards') AS relation")).rows;
      assert.equal(relation, null);
      await sql.query(await readFile(new URL('../../migrations/domain/0009_client_bonus_ledger.sql', import.meta.url), 'utf8'));
      await sql.query(`INSERT INTO public.epilaniya_client_bonus_cards
        (id, network_id, client_id, type, name, status, source_system, source_tenant, source_card_id)
        VALUES (11, 1, 31, 'bonus', 'private name', 'active', 'yclients', '624783', '777'),
          (12, 1, 32, 'bonus', 'private name 2', 'active', 'yclients', '624783', '778'),
          (13, 2, 33, 'bonus', 'another network', 'active', 'yclients', '624783', '777')`);
      await sql.query(`INSERT INTO public.epilaniya_client_bonus_entries
        (id, network_id, card_id, branch_id, kind, amount_minor, effective_at, source_system,
          source_tenant, source_reference, source_type, source_payload)
        VALUES (21, 1, 11, NULL, 'debit', -120, '2026-03-03T00:00:00.000001Z', 'yclients',
            '624783', '43001', 'redemption', '{"visitId":"88001","itemRecordId":"private text","phone":"9995551234"}'),
          (22, 1, 11, 501, 'credit', 9, '2026-03-03T03:00:00.000002+03:00', 'yclients',
            '624783', '43002', 'accrual', '{"programId":"68684"}'),
          (23, 1, 11, 501, 'credit', 20, '2026-04-03T00:00:00Z', 'yclients', '624783', '43003', 'accrual', '{}'),
          (24, 1, 12, 502, 'credit', 30, '2026-03-04T00:00:00Z', 'yclients', '624783', '43004', 'accrual', '{}'),
          (25, 2, 13, 503, 'credit', 40, '2026-03-04T00:00:00Z', 'yclients', '624783', '43005', 'accrual', '{}')`);
      const tx = { networkId: '1', query: (text, params) => sql.query(text, params) };
      const result = await exportClientBonusLedger(tx, owner, query('&cardId=11'));
      assert.equal(result.rowCount, 2);
      const [head, ...data] = result.body.trimEnd().split('\r\n');
      const entries = data.map(line => Object.fromEntries(head.split(',').map((key, index) => [key, line.split(',')[index]])));
      assert.deepEqual(entries.map(entry => [entry.client_id, entry.card_id, entry.entry_id, entry.effective_at_utc,
        entry.branch_id, entry.amount_minor, entry.source_reference, entry.source_visit_id, entry.source_record_id]),
      [
        ['31', '11', '21', '2026-03-03T00:00:00.000001Z', '', '-120', '43001', '88001', ''],
        ['31', '11', '22', '2026-03-03T00:00:00.000002Z', '501', '9', '43002', '', ''],
      ]);
      assert.doesNotMatch(result.body, /43003|43004|43005|private text|9995551234|private name/);
      assert.equal((await exportClientBonusLedger(tx, reader, query())).rowCount, 3);
    } finally {
      await sql.query('ROLLBACK');
      await sql.end();
    }
  });
