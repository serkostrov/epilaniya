import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { activeBonusCardPolicies, adjustClientBonus, issueClientBonusCard, parseClientBonusesQuery, readClientBonuses, requireMergeWithoutLosingBonusCards } from '../../modules/domain/finance/client-bonuses.mjs';
import { saveClientWithAutoBonusCard } from '../../modules/domain/crm/clients.mjs';
import { authorizeStoredReceiptReplay } from '../../modules/domain/operations/stored-receipt-replay.mjs';

const url = process.env.EPILANIYA_SYNTHETIC_PG_URL;
const branch = (id, active = true) => ({ module: 'branches', recordID: id, network_id: '1', active });
const client = (id, network = '1') => ({ module: 'clients', recordID: id, network_id: network, active: true });
const access = { readableModules: ['branches', 'clients'], operations: ['adjust_client_bonuses'] };
const actor = { id: '90', name: 'Тестовый администратор', networkId: '1', branches: ['10'], access, allowedActions: ['WF-01'] };
const unrestricted = { ...actor, access: { ...access, allBranches: true } };
const request = {
  networkId: '1', mode: 'bonus_adjust', clientId: '101', cardId: '1001', branchId: '10',
  direction: 'credit', amountMinor: '200', reason: ' Проверка начисления ',
};
const migration = new URL('../../migrations/domain/0009_client_bonus_ledger.sql', import.meta.url);
const policyMigration = new URL('../../migrations/domain/0010_client_bonus_card_policy.sql', import.meta.url);

function transaction(sql, operationId) {
  return {
    networkId: '1',
    operationId,
    query: (query, args) => sql.query(query, args),
    lock: key => sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [key]),
    async get(handle, id) {
      if (handle === 'branches') return branch(id, id !== '30');
      assert.equal(handle, 'clients');
      return id === '103' ? client(id, '2') : client(id);
    },
    async list(handle) {
      assert.equal(handle, 'branches');
      return [branch('10'), branch('20')];
    },
  };
}

test('bonus queries reject mixed context, duplicate keys and unsafe pagination', () => {
  assert.deepEqual(parseClientBonusesQuery(new URLSearchParams('networkId=1&cardId=5&beforeId=2&limit=1&branchId=10')),
    { networkId: '1', cardId: '5', beforeId: '2', limit: 1, branchId: '10' });
  for (const query of ['networkId=1&branchId=0', 'networkId=1&beforeId=2', 'networkId=1&networkId=2',
    'networkId=9223372036854775808', 'networkId=1&limit=01', 'networkId=1&limit=101']) {
    assert.throws(() => parseClientBonusesQuery(new URLSearchParams(query)), { code: 'CLIENT_BONUS_QUERY_INVALID' });
  }
});

test('PostgreSQL bonus ledger preserves source history, permissions and exact available amounts', { skip: !url }, async () => {
  const target = new URL(url);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) && target.pathname === '/synthetic',
    'requires a disposable local synthetic database');
  const sql = new pg.Client({ connectionString: url });
  await sql.connect();
  try {
    await sql.query('BEGIN');
    assert.equal((await sql.query("SELECT to_regclass('public.epilaniya_client_bonus_cards') AS table")).rows[0].table, null);
    await sql.query('CREATE TABLE public.users (id bigint PRIMARY KEY, name text); INSERT INTO public.users VALUES (90, \'Тестовый администратор\')');
    await sql.query(await readFile(migration, 'utf8'));
    await sql.query(await readFile(policyMigration, 'utf8'));
    await sql.query(`INSERT INTO public.epilaniya_client_bonus_cards
      (id, network_id, client_id, type, name, status, source_system, source_tenant, source_card_id, source_card_type_id, source_payload)
      VALUES (1001, 1, 101, 'loyalty', 'Бонусная карта', 'active', 'yclients', '624783', '81', '35906', '{"cardNumber":"B-81","hidden":"fixture"}'),
        (1002, 1, 101, 'loyalty', 'Ожидает сверки', 'reconciliation_required', 'yclients', '624783', '82', NULL, '{}'),
        (1003, 1, 102, 'loyalty', 'Другая карта', 'active', 'yclients', '624783', '83', NULL, '{}'),
        (1004, 2, 101, 'loyalty', 'Другая сеть', 'active', 'yclients', '624783', '81', '35906', '{}')`);
    await sql.query(`INSERT INTO public.epilaniya_client_bonus_entries
      (id, network_id, card_id, branch_id, kind, amount_minor, effective_at, source_system, source_tenant, source_reference, source_type)
      VALUES (100, 1, 1001, 10, 'debit', -500, '2024-03-03T00:00:00.000001Z', 'yclients', '624783', '1', '3'),
        (102, 1, 1001, 10, 'expiry', 0, '2024-03-03T00:00:00.000002Z', 'yclients', '624783', '2', '7'),
        (101, 1, 1001, 10, 'credit', 100, '2024-03-03T00:00:00.000003Z', 'yclients', '624783', '3', '2'),
        (103, 1, 1001, 20, 'credit', 200, '2024-04-03T00:00:00Z', 'yclients', '624783', '4', '2'),
        (104, 1, 1002, 10, 'credit', 600, '2024-05-03T00:00:00Z', 'yclients', '624783', '5', '2'),
        (105, 2, 1004, NULL, 'credit', 999, '2024-05-03T00:00:00Z', 'yclients', '624783', '6', '2')`);
    const tx = transaction(sql, '900');
    const read = (acting, query = '') => readClientBonuses(tx, acting, '101',
      parseClientBonusesQuery(new URLSearchParams('networkId=1' + query)));
    const first = await read(actor, '&limit=1');
    assert.deepEqual(first.editableBranchIds, ['10']);
    assert.deepEqual(first.issuableCardTypes, []);
    assert.deepEqual(first.cards.map(({ id, number, balanceMinor }) => [id, number, balanceMinor]),
      [['1001', 'B-81', '-200'], ['1002', null, null]]);
    assert.equal(first.history.entries[0].id, '101');
    assert.equal(first.history.nextBeforeId, '101');
    const second = await read(actor, '&cardId=1001&beforeId=101&limit=1');
    assert.equal(second.history.entries[0].id, '102');
    assert.equal(second.history.entries[0].amountMinor, '0');
    assert.equal((await read(unrestricted)).history.entries[0].id, '103');
    await assert.rejects(read(actor, '&cardId=1001&beforeId=103'), { code: 'CLIENT_BONUS_CURSOR_INVALID' });
    await assert.rejects(read(actor, '&cardId=1003'), { code: 'CLIENT_BONUS_CARD_NOT_FOUND' });
    await assert.rejects(read({ ...actor, access: { ...access, readableModules: [] } }), { code: 'ROLE_FORBIDDEN' });

    const credit = await adjustClientBonus(tx, actor, { ...request, amountMinor: '100' });
    assert.equal(credit.card.balanceMinor, '-100');
    assert.equal(credit.entry.actorName, actor.name);
    assert.equal(credit.entry.reason, 'Проверка начисления');
    assert.equal(credit.entry.sourceType, 'manual_credit');
    await assert.rejects(adjustClientBonus(tx, actor, { ...request, direction: 'debit', amountMinor: '1' }),
      { code: 'CLIENT_BONUS_INSUFFICIENT_BALANCE' });
    await assert.rejects(adjustClientBonus(tx, actor, { ...request, cardId: '1002' }),
      { code: 'CLIENT_BONUS_CARD_INACTIVE' });
    await assert.rejects(adjustClientBonus(tx, actor, { ...request, branchId: '20' }), { code: 'BRANCH_FORBIDDEN' });
    await assert.rejects(adjustClientBonus(tx, unrestricted, { ...request, branchId: '30' }), { code: 'BRANCH_INACTIVE' });
    await assert.rejects(adjustClientBonus(tx, actor, { ...request, clientId: '103' }), { code: 'NETWORK_FORBIDDEN' });
    await assert.rejects(adjustClientBonus(tx, actor, { ...request, sourceReference: 'invalid' }),
      { code: 'CLIENT_BONUS_ADJUSTMENT_INVALID' });
    await assert.rejects(adjustClientBonus(tx, { ...actor, access: { ...access, operations: [] } }, request), { code: 'ROLE_FORBIDDEN' });
    await assert.rejects(authorizeStoredReceiptReplay(tx, { ...actor, allowedActions: [] }, 'WF-01', request, { result: credit }),
      { code: 'ROLE_FORBIDDEN' });
    assert.deepEqual(await authorizeStoredReceiptReplay(tx, actor, 'WF-01', request, { result: credit }), { result: credit });

    tx.operationId = '901';
    assert.equal((await adjustClientBonus(tx, actor, { ...request, amountMinor: '300' })).card.balanceMinor, '200');
    tx.operationId = '902';
    const debit = await adjustClientBonus(tx, actor, { ...request, direction: 'debit', amountMinor: '200' });
    assert.equal(debit.card.balanceMinor, '0');
    assert.equal(debit.entry.amountMinor, '-200');
    await sql.query(`INSERT INTO public.epilaniya_client_bonus_card_policy
      (network_id, card_type_id, version, name, source_system, source_tenant, source_type_id,
       effective_at, enabled, branch_ids, auto_issue, card_inactive_days, redemption_services, redemption_goods,
       redemption_max_bps, accrual_program)
      VALUES (1, '35906', 1, 'БОНУСНЫЙ СЧЕТ', 'yclients', '624783', '35906', '2024-01-01', true, '{10,20}', true,
        365, 'all', 'selected', 10000, '{"sourceProgramId":"68684","basis":"paid_eligible_services","lotExpiresAfterMonths":6,"tiers":[{"minimumPaidMinor":"100","rateBps":400},{"minimumPaidMinor":"300000","rateBps":800}]}'),
        (1, '35903', 1, 'КЛУБНАЯ КАРТА', 'yclients', '624783', '35903', '2024-01-01', true, '{10,20}', false, NULL, 'all', 'all', NULL, NULL),
        (1, '35903', 2, 'Будущая версия', 'yclients', '624783', '35903', '2099-01-01', false, '{10,20}', false, NULL, 'all', 'all', NULL, NULL),
        (1, '77', 1, 'Выключенная карта', 'yclients', '624783', '77', '2024-01-01', true, '{10}', false, NULL, 'all', 'all', NULL, NULL),
        (1, '77', 2, 'Выключенная карта', 'yclients', '624783', '77', '2024-02-01', false, '{10}', false, NULL, 'all', 'all', NULL, NULL),
        (1, '88', 1, 'Карта другого филиала', 'yclients', '624783', '88', '2024-01-01', true, '{20}', false, NULL, 'all', 'all', NULL, NULL)`);
    const issue = { networkId: '1', mode: 'bonus_issue', clientId: '101', branchId: '10', cardTypeId: '35903', reason: ' Выдана в салоне ' };
    assert.deepEqual((await read(actor)).issuableCardTypes, [{ id: '35903', name: 'КЛУБНАЯ КАРТА', branchIds: ['10'] }]);
    assert.deepEqual((await activeBonusCardPolicies(tx, { branchIds: ['10'], autoIssue: true })).map(policy => policy.id), ['35906']);
    for (const cardTypeId of ['35906', '77', '88']) {
      await assert.rejects(issueClientBonusCard(tx, actor, { ...issue, cardTypeId }), { code: 'CLIENT_BONUS_CARD_TYPE_UNAVAILABLE' });
    }
    await assert.rejects(issueClientBonusCard(tx, { ...actor, access: { ...access, operations: [] } }, issue), { code: 'ROLE_FORBIDDEN' });
    tx.operationId = '906';
    const issued = await issueClientBonusCard(tx, actor, issue);
    assert.equal(issued.card.sourceCardTypeId, issue.cardTypeId);
    assert.equal(issued.card.balanceMinor, '0');
    assert.deepEqual(issued.issue, { clientId: '101', branchId: '10', actorId: '90', operationId: '906',
      reason: 'Выдана в салоне', cardTypeId: '35903', policyVersion: 1, sourceType: 'manual_issue' });
    assert.deepEqual((await read(actor)).issuableCardTypes, []);
    await assert.rejects(issueClientBonusCard(tx, actor, issue), { code: 'CLIENT_BONUS_CARD_TYPE_UNAVAILABLE' });
    assert.deepEqual(await authorizeStoredReceiptReplay(tx, actor, 'WF-01', issue, { result: issued }), { result: issued });
    await assert.rejects(requireMergeWithoutLosingBonusCards(tx, ['101']), { code: 'CLIENT_BONUS_MERGE_RECONCILIATION_REQUIRED' });
    await requireMergeWithoutLosingBonusCards(tx, ['901']);
    for (const statement of [
      'UPDATE public.epilaniya_client_bonus_entries SET reason = \'changed\' WHERE id = 100',
      'DELETE FROM public.epilaniya_client_bonus_entries WHERE id = 100',
      'TRUNCATE public.epilaniya_client_bonus_entries',
    ]) {
      await sql.query('SAVEPOINT check_immutable');
      await assert.rejects(sql.query(statement), { code: '23514' });
      await sql.query('ROLLBACK TO SAVEPOINT check_immutable');
    }
  } finally {
    await sql.query('ROLLBACK').catch(() => {});
    await sql.end();
  }
});

test('a transaction started before a committed debit cannot spend the same bonuses', { skip: !url }, async () => {
  const target = new URL(url);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) && target.pathname === '/synthetic',
    'requires a disposable local synthetic database');
  const previous = new pg.Client({ connectionString: url });
  const next = new pg.Client({ connectionString: url });
  await previous.connect();
  await next.connect();
  let schemaCreated = false;
  try {
    await next.query('BEGIN');
    assert.equal((await next.query("SELECT to_regclass('public.epilaniya_client_bonus_cards') AS table")).rows[0].table, null);
    await next.query(await readFile(migration, 'utf8'));
    await next.query(await readFile(policyMigration, 'utf8'));
    await next.query(`INSERT INTO public.epilaniya_client_bonus_cards
      (id, network_id, client_id, type, name, status, source_system, source_tenant, source_card_id)
      VALUES (1001, 1, 101, 'loyalty', 'Бонусная карта', 'active', 'yclients', '624783', '81')`);
    await adjustClientBonus(transaction(next, '903'), actor, request);
    await next.query('COMMIT');
    schemaCreated = true;

    const debit = { ...request, direction: 'debit' };
    await previous.query('BEGIN');
    await next.query('BEGIN');
    assert.equal((await adjustClientBonus(transaction(next, '904'), actor, debit)).card.balanceMinor, '0');
    await next.query('COMMIT');
    await assert.rejects(adjustClientBonus(transaction(previous, '905'), actor, debit),
      { code: 'CLIENT_BONUS_INSUFFICIENT_BALANCE' });
  } finally {
    await previous.query('ROLLBACK').catch(() => {});
    await next.query('ROLLBACK').catch(() => {});
    if (schemaCreated) await next.query(`DROP TABLE public.epilaniya_client_bonus_card_policy,
      public.epilaniya_client_bonus_entries, public.epilaniya_client_bonus_cards;
      DROP FUNCTION public.epilaniya_valid_bonus_accrual_program(jsonb);
      DROP FUNCTION public.epilaniya_reject_bonus_history_mutation()`);
    await previous.end();
    await next.end();
  }
});

test('only a new client created in an explicit active branch receives automatically issued cards', async () => {
  const issued = [];
  const actor = { id: '90', networkId: '1', branches: ['10'], access: {}, allowedActions: ['WF-01'] };
  const tx = {
    networkId: '1',
    operationId: '900',
    async lock() {},
    async get(handle, id) {
      assert.equal(handle, 'branches');
      return branch(id);
    },
    async create(handle) {
      assert.equal(handle, 'clients');
      return client('101');
    },
    async query(sql, args) {
      if (sql.includes('WITH latest')) {
        assert.equal(args[3], true);
        assert.deepEqual(args[1], ['10']);
        return { rows: [{ id: '35906', version: 1, name: 'БОНУСНЫЙ СЧЕТ' }] };
      }
      assert.match(sql, /INSERT INTO public.epilaniya_client_bonus_cards/);
      issued.push(JSON.parse(args[5]).issue);
      return { rows: [{ id: '600', name: args[2], status: 'active', source_system: 'crm' }] };
    },
  };
  await saveClientWithAutoBonusCard(tx, actor, { networkId: '1', fullName: 'Клиент сети' });
  assert.equal(issued.length, 0);
  await assert.rejects(saveClientWithAutoBonusCard(tx, actor, { networkId: '1', branchId: '20', fullName: 'Клиент филиала' }),
    { code: 'BRANCH_FORBIDDEN' });
  await saveClientWithAutoBonusCard(tx, actor, { networkId: '1', branchId: '10', fullName: 'Клиент филиала' });
  assert.deepEqual(issued.map(({ branchId, cardTypeId, operationId, sourceType }) => [branchId, cardTypeId, operationId, sourceType]),
    [['10', '35906', '900', 'auto_issue']]);
});
