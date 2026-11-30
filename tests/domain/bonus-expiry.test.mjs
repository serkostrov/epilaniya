import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { expiredBonusLots, outstandingBonusLots, postClientBonusExpiries } from '../../modules/domain/finance/bonus-expiry.mjs';
import { changeVisitAttendance } from '../../modules/domain/visits/visit-attendance.mjs';

const zone = 'Europe/Volgograd';
const entry = (id, amount, at, sourceType = 'manual_credit', payload = {}) =>
  ({ id, amount_minor: String(amount), effective_at: at, source_type: sourceType,
    source_system: 'crm', source_payload: payload });
const expiry = (id, amount, expiresAt) => ({ id, amount: BigInt(amount), expiresAt, inactiveDays: 365 });
const inactivity = (attendedAt, issuedAt = '2025-01-01T10:00:00Z') =>
  ({ issuedAt, attendedAt, days: 365, timezone: zone });
const expires = (entries, at, attendedAt) => outstandingBonusLots(entries, Date.parse(at), inactivity(attendedAt));

test('365 civil days expire unused points even if the client visits on or after the deadline', () => {
  const old = '2025-01-04T10:00:00Z';
  const at = '2026-01-03T21:00:00.000Z';
  const entries = [entry('1', 200, old), entry('2', -30, '2025-10-04T07:00:00Z', 'redemption')];
  assert.deepEqual(expires(entries, '2026-01-03T20:59:59.999Z', [old]), []);
  assert.deepEqual(expires(entries, at, [old]), [expiry('1', 170, at)]);
  assert.deepEqual(expires(entries, '2026-01-04T08:00:00Z', [old, '2026-01-04T10:00:00Z']), [expiry('1', 170, at)]);
  assert.deepEqual(expires(entries, '2026-01-06T08:00:00Z', [old, '2026-01-06T10:00:00Z']), [expiry('1', 170, at)]);
  assert.deepEqual(expires(entries, at, [old, '2026-01-03T10:00:00Z']), []);
});

test('inactivity expiry preserves a six-month lot deadline and newly granted points', () => {
  const first = '2025-01-04T10:00:00Z';
  const through = '2026-02-06T12:00:00Z';
  const at = '2026-01-03T21:00:00.000Z';
  const entries = [entry('1', 200, first),
    entry('2', 300, '2025-02-06T12:00:00Z', 'accrual', { program: { lotExpiresAfterMonths: 6 } }),
    entry('3', 400, '2026-01-05T07:00:00Z'),
    entry('4', -20, '2026-01-05T08:00:00Z', 'manual_debit')];
  assert.deepEqual(expires(entries, through, [first]), [expiry('1', 200, at),
    { id: '2', amount: 300n, expiresAt: '2025-08-06T12:00:00.000Z' }]);
  const posted = [entries[0], entries[1], entry('5', -300, '2025-08-06T12:00:00Z', 'lot-expiry:2', { creditEntryId: '2' }),
    entry('6', -200, at, 'lot-expiry:1', { creditEntryId: '1' }), ...entries.slice(2)];
  assert.deepEqual(expires(posted, through, [first]), []);
});

const pgUrl = process.env.EPILANIYA_SYNTHETIC_BONUS_IMPORT_PG_URL;

test('attendance posts expired CRM points once, while booked and no-show visits leave the cutoff unchanged', { skip: !pgUrl }, async () => {
  const url = new URL(pgUrl);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname === '/synthetic_import');
  const sql = new pg.Client({ connectionString: pgUrl });
  await sql.connect();
  try {
    await sql.query('BEGIN');
    await sql.query("SELECT pg_advisory_xact_lock(hashtextextended('synthetic_bonus_finance_ddl',0))");
    for (const file of ['0009_client_bonus_ledger', '0010_client_bonus_card_policy']) {
      await sql.query(await readFile(new URL(`../../migrations/domain/${file}.sql`, import.meta.url), 'utf8'));
    }
    await sql.query(`INSERT INTO public.epilaniya_client_bonus_card_policy
      (network_id,card_type_id,version,name,source_system,source_tenant,source_type_id,effective_at,
       enabled,branch_ids,auto_issue,card_inactive_days,redemption_services,redemption_goods)
      VALUES (1,'35906',1,'Бонусный счёт','yclients','624783','35906','2020-01-01',true,'{3}',true,365,'all','none'),
        (1,'35906',2,'Бонусный счёт','yclients','624783','35906','2024-02-01',true,'{3}',true,null,'all','none');
      INSERT INTO public.epilaniya_client_bonus_cards
        (id,network_id,client_id,type,name,status,source_system,source_tenant,source_card_id,source_card_type_id,created_at,source_payload)
      VALUES (20,1,2,'bonus','Бонусный счёт','active','crm','native','issue:2:35906','35906','2024-01-01T10:00:00Z','{"issue":{"policyVersion":1}}'),
        (21,1,2,'bonus','Бонусный счёт','active','yclients','624783','100','35906','2024-01-01T10:00:00Z','{}'),
        (22,1,3,'bonus','Бонусный счёт','active','crm','native','issue:3:35906','35906','2024-01-01T10:00:00Z','{}');
      INSERT INTO public.epilaniya_client_bonus_entries
        (id,network_id,card_id,branch_id,kind,amount_minor,effective_at,actor_id,reason,operation_id,
         source_system,source_tenant,source_type,source_reference)
      VALUES (1,1,20,3,'credit',100,'2024-01-01T10:00:00Z',4,'Test',5,'crm','native','manual_credit',null),
        (2,1,20,3,'debit',-25,'2024-01-02T10:00:00Z',4,'Test',6,'crm','native','manual_debit',null),
        (3,1,21,3,'opening',200,'2024-01-01T10:00:00Z',null,'Test',null,'yclients','624783','opening','source:100'),
        (4,1,22,3,'credit',40,'2024-01-01T10:00:00Z',4,'Test',8,'crm','native','manual_credit',null)`);
    await sql.query("SELECT setval('public.epilaniya_client_bonus_entries_id_seq',4)");
    const row = (recordID, fields) => ({ recordID, network_id: '1', ...fields });
    const state = (id, code, counts_as_attended) => row(id, { entity_kind: 'visit', active: true, code, counts_as_attended });
    const states = [state('40', 'arrived', true), state('41', 'booked', false), state('42', 'no_show', false)];
    const future = new Date(Date.now() + 30_000).toISOString();
    let visit = row('30', { module: 'visits', client_id: '2', branch_id: '3', revision: 1, state_id: '41',
      starts_at: future, source_legacy_visit_id: '22' });
    const historical = [row('31', { starts_at: '2024-01-01T10:00:00Z', state_id: '40' }),
      row('32', { starts_at: '2024-12-30T10:00:00Z', state_id: '42' })];
    const actor = { id: '4', networkId: '1', superuser: true };
    const tx = {
      networkId: '1', operationId: '7', query: (text, args) => sql.query(text, args),
      lock: key => sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [key]),
      async get(handle, id) {
        return { networks: row('1', { timezone: zone }), visits: visit,
          clients: row('2', { active: true }), lifecycle_states: states.find(s => s.recordID === id) }[handle];
      },
      async list(handle) { return { lifecycle_states: states, visits: [visit, ...historical] }[handle] ?? []; },
      async update(handle, id, patch) {
        assert.equal(handle, 'visits');
        assert.equal(id, visit.recordID);
        visit = { ...visit, ...patch, revision: visit.revision + 1 };
        return visit;
      },
      async audit() {},
      async create() { return row('80', {}); },
    };
    const at = '2024-12-30T21:00:00.000Z';
    assert.deepEqual(await expiredBonusLots(tx, '20'), [expiry('1', 75, at)]);
    assert.deepEqual(await expiredBonusLots(tx, '21'), []);
    assert.deepEqual(await expiredBonusLots(tx, '22'), [expiry('4', 40, at)]);
    assert.deepEqual(await expiredBonusLots({ ...tx, networkId: '2' }, '20'), []);
    await changeVisitAttendance(tx, actor, { visitId: '30', expectedRevision: 1, stateId: '40' }, {});
    assert.deepEqual(await expiredBonusLots(tx, '20'), []);
    await postClientBonusExpiries(tx, actor, visit);
    const ledger = (await sql.query(`SELECT id::text, amount_minor::text, effective_at, reason, operation_id::text, source_payload
      FROM public.epilaniya_client_bonus_entries WHERE kind='expiry'`)).rows;
    assert.deepEqual(ledger, [{ id: '5', amount_minor: '-75', effective_at: new Date(at),
      reason: 'Истёк срок действия бонусов: 365 дней без визита', operation_id: '7',
      source_payload: { creditEntryId: '1', expiresAt: at, inactiveDays: 365 } }]);
  } finally {
    await sql.query('ROLLBACK');
    await sql.end();
  }
});
