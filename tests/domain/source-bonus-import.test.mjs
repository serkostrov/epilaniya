import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { importSourceBonuses } from '../../modules/domain/imports/source-bonus-import.mjs';
import { digest } from '../../modules/domain/store.mjs';

const url = process.env.EPILANIYA_SYNTHETIC_BONUS_IMPORT_PG_URL;
const opening = '1'.repeat(64);
const closing = '2'.repeat(64);
const actor = { id: '80', networkId: '1', roles: ['owner'], access: { allBranches: true }, allowedActions: ['WF-27'] };
const packet = {
  networkId: '1', mode: 'preview', sourceSystem: 'yclients', sourceTenant: '624783',
  mappingVersion: 'yclients-bonuses-v1', sourceFileIds: ['6', '7'], checksums: { 6: opening, 7: closing },
  records: [{
    module: 'yclients_bonus_cards', externalId: '600',
    data: {
      cardTypeId: '35906', name: 'БОНУСНЫЙ СЧЕТ',
      ownerKeys: [{ branchSourceId: '641454', clientSourceId: '950' }],
      openingBalanceMinor: '1000', reportedBalanceMinor: '300',
      sourcePayload: {
        openingCapturedAt: '2024-01-01T00:00:00Z', balanceCapturedAt: '2024-03-01T00:00:00Z',
        openingEvidence: opening, closingEvidence: closing, cardNumber: '000600',
      },
      entries: [{
        sourceReference: '700', sourceType: 'redemption', kind: 'debit', amountMinor: '-700',
        effectiveAt: '2024-01-30T12:00:00+04:00',
        sourcePayload: { operationStatus: '1', typeId: '3', isLoyaltyWithdraw: true, branchSourceId: '641454' },
      }],
    },
  }],
};
const verification = request => ({
  packetHash: digest(request.records), files: [{ sha256: opening }, { sha256: closing }],
});
const failWithoutQueries = {
  networkId: '1',
  query() { assert.fail('no database access expected'); },
};

test('bonus import requires current network-wide owner permission and both attached balance proofs', async () => {
  await assert.rejects(importSourceBonuses(failWithoutQueries, { ...actor, access: {} }, packet),
    { code: 'BRANCH_FORBIDDEN' });
  await assert.rejects(importSourceBonuses(failWithoutQueries, { ...actor, allowedActions: [] }, packet),
    { code: 'ROLE_FORBIDDEN' });
  await assert.rejects(importSourceBonuses(failWithoutQueries, actor, { ...packet, networkId: '2' }),
    { code: 'NETWORK_FORBIDDEN' });
  await assert.rejects(importSourceBonuses(failWithoutQueries, actor, packet, {
    verified: { ...verification(packet), files: [{ sha256: opening }] },
  }), { code: 'BONUS_IMPORT_EVIDENCE_REQUIRED' });
});

test('PostgreSQL import reconciles balance and ownership, appends dated history and skips identical imports', { skip: !url }, async () => {
  const target = new URL(url);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) && target.pathname === '/synthetic_import');
  const sql = new pg.Client({ connectionString: url });
  await sql.connect();
  try {
    await sql.query('BEGIN');
    await sql.query("SELECT pg_advisory_xact_lock(hashtextextended('synthetic_bonus_finance_ddl',0))");
    await sql.query(await readFile(new URL('../../migrations/domain/0009_client_bonus_ledger.sql', import.meta.url), 'utf8'));
    await sql.query(await readFile(new URL('../../migrations/domain/0010_client_bonus_card_policy.sql', import.meta.url), 'utf8'));
    let clientRevision = 1, backupChecked = false, runs = 0;
    const tx = {
      networkId: '1',
      query: (query, args) => sql.query(query, args),
      lock: key => sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [key]),
      async list(handle, options) {
        if (handle === 'branches' && options.where.code === 'YC-641454') {
          return [{ module: 'branches', network_id: '1', recordID: '50' }];
        }
        assert.equal(handle, 'external_ids');
        const { external_id, source_tenant } = options.where;
        return external_id === '950' && source_tenant === '641454'
          ? [{ recordID: '51', target_record_id: '52', revision: 1 }] : [];
      },
      async get(handle, id) {
        assert.equal(handle, 'clients');
        assert.equal(id, '52');
        return { module: handle, network_id: '1', recordID: id, revision: clientRevision, active: true };
      },
      async create(handle, data) {
        assert.equal(handle, 'import_runs');
        assert.equal(data.approved_by, actor.id);
        runs++;
        return { recordID: String(55 + runs) };
      },
    };
    const run = request => importSourceBonuses(tx, actor, request, {
      verified: verification(request),
      verifyBackup(reference) { assert.equal(reference, 'synthetic-backup'); backupChecked = true; },
    });
    const mismatch = structuredClone(packet);
    mismatch.records[0].data.reportedBalanceMinor = '10';
    assert.equal((await run(mismatch)).issues[0].code, 'BONUS_IMPORT_BALANCE_MISMATCH');
    const unmapped = structuredClone(packet);
    unmapped.records[0].data.ownerKeys[0].clientSourceId = '951';
    assert.equal((await run(unmapped)).issues[0].code, 'BONUS_IMPORT_CLIENT_MAPPING_REQUIRED');
    const preview = await run(packet);
    assert.equal(preview.issues.length, 0);
    assert.equal((await sql.query('SELECT count(*)::int AS n FROM epilaniya_client_bonus_cards')).rows[0].n, 0);
    const apply = { ...packet, mode: 'apply', confirm: true, backupReference: 'synthetic-backup' };
    clientRevision++;
    await assert.rejects(run({ ...apply, previewHash: preview.previewHash }), { code: 'IMPORT_PREVIEW_CHANGED' });
    assert.equal(backupChecked, false);
    const refreshed = await run(packet);
    assert.equal((await run({ ...apply, previewHash: refreshed.previewHash })).inserted, 1);
    assert.equal(backupChecked, true);
    const result = (await sql.query(`SELECT client_id::text, kind, amount_minor::text, branch_id::text, effective_at
      FROM epilaniya_client_bonus_cards c JOIN epilaniya_client_bonus_entries e ON c.id = e.card_id
      ORDER BY effective_at`)).rows;
    assert.deepEqual(result.map(row => [row.client_id, row.kind, row.amount_minor, row.branch_id, row.effective_at.toISOString()]), [
      ['52', 'opening', '1000', null, '2024-01-01T00:00:00.000Z'],
      ['52', 'debit', '-700', '50', '2024-01-30T08:00:00.000Z'],
    ]);
    const conflict = structuredClone(packet);
    conflict.records[0].externalId = '601';
    assert.equal((await run(conflict)).issues[0].code, 'BONUS_IMPORT_OPERATION_CONFLICT');
    const repeated = await run(packet);
    assert.equal(repeated.skipped, 1);
    assert.equal((await run({ ...apply, previewHash: repeated.previewHash })).inserted, 0);
    const cutover = structuredClone(packet);
    cutover.records[0].externalId = '602';
    const cutoverCard = cutover.records[0].data;
    delete cutoverCard.openingBalanceMinor;
    cutoverCard.entries[0].sourceReference = '701';
    cutoverCard.reportedBalanceMinor = '400';
    cutoverCard.sourcePayload = {
      balanceMethod: 'cutover_reconciliation', balanceCapturedAt: '2024-03-01T00:00:00Z',
      closingEvidence: closing, historyEvidence: opening, historyCompleteThrough: '2024-03-02T00:00:00Z',
    };
    const cutoverPreview = await run(cutover);
    assert.equal(cutoverPreview.issues.length, 0);
    await run({ ...cutover, mode: 'apply', confirm: true,
      backupReference: 'synthetic-backup', previewHash: cutoverPreview.previewHash });
    const cutoverEntry = (await sql.query(`SELECT source_type, amount_minor::text, effective_at
      FROM epilaniya_client_bonus_entries WHERE source_reference = 'cutover:602'`)).rows[0];
    assert.equal(cutoverEntry.source_type, 'cutover_reconciliation');
    assert.equal(cutoverEntry.amount_minor, '1100');
    assert.equal(cutoverEntry.effective_at.toISOString(), '2024-03-01T00:00:00.000Z');
    assert.equal((await sql.query('SELECT count(*)::int AS n FROM epilaniya_client_bonus_entries')).rows[0].n, 4);
  } finally {
    await sql.query('ROLLBACK');
    await sql.end();
  }
});
