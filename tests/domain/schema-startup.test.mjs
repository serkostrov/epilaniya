import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareDomainSchema, assertDomainSchemaReady } from '../../modules/domain/schema-startup.mjs';

function table(name, required, optional, primaryKey) {
  const fields = entries => Object.fromEntries(Object.entries(entries).map(([key, type]) => [key, { type, notNull: true }]));
  return { name, kind: 'r', columns: { ...fields(required), ...Object.fromEntries(Object.entries(optional).map(([key, type]) => [key, { type, notNull: false }])) },
    constraints: primaryKey ? [{ type: 'p', columns: primaryKey, validated: true, deferrable: false }] : [] };
}

// Independent fixture represents the schema created by the audited PROD migrate
// and report-storage contracts; no production records or credentials are used.
function readyCatalog() {
  const slots = table('epilaniya_slot_locks', { reservation_id: 'int8', network_id: 'int8', branch_id: 'int8', resource_key: 'text', starts_at: 'timestamptz', ends_at: 'timestamptz' }, { hold_expires_at: 'timestamptz' }, ['reservation_id']);
  slots.constraints.push(
    { type: 'c', validated: true, definition: 'CHECK ((starts_at < ends_at))' },
    { type: 'x', validated: true, deferrable: false, definition: "EXCLUDE USING gist (network_id WITH =, resource_key WITH =, tstzrange(starts_at, ends_at, '[)'::text) WITH &&)" },
  );
  return [
    table('epilaniya_command_receipts', { network_id: 'int8', operation_key: 'text', actor_id: 'int8', command: 'text', request_hash: 'text', created_at: 'timestamptz' }, { operation_id: 'int8', status: 'int4', response: 'jsonb' }, ['network_id', 'operation_key']),
    table('epilaniya_access_changes', { id: 'int8', network_id: 'int8', actor_id: 'int8', request: 'jsonb', state: 'text', attempts: 'int4', next_attempt_at: 'timestamptz', created_at: 'timestamptz', updated_at: 'timestamptz' }, { result: 'jsonb', error: 'jsonb' }, ['id']),
    slots,
    table('epilaniya_report_trace', { network_id: 'int8', run_id: 'int8', policy_id: 'int8', source_entity: 'text', source_record_id: 'int8', payload: 'jsonb' }, {}, ['network_id', 'run_id', 'policy_id', 'source_entity', 'source_record_id']),
    table('compose_record', Object.fromEntries(['id', 'rel_module', 'rel_namespace', 'revision', 'meta', 'owned_by', 'created_at', 'created_by', 'updated_at', 'updated_by', 'deleted_at', 'deleted_by', 'values'].map(name => [name, name === 'values' ? 'jsonb' : 'int8'])), {}),
    table('epilaniya_call_recordings', { network_id: 'int8', call_id: 'int8', lead_id: 'int8', audio: 'bytea', created_at: 'timestamptz' }, { branch_id: 'int8' }, ['network_id', 'call_id']),
    table('epilaniya_sipout_cdr_cursors', { network_id: 'int8', connection_id: 'int8', config_hash: 'text', cursor_at: 'timestamptz', next_poll_at: 'timestamptz', last_error: 'text', unmapped_count: 'int4', updated_at: 'timestamptz' }, { lease_token: 'text', lease_until: 'timestamptz', last_unmapped_at: 'timestamptz' }, ['network_id', 'connection_id']),
    table('epilaniya_client_bonus_cards', {
      id: 'int8', network_id: 'int8', client_id: 'int8', type: 'text', name: 'text', status: 'text',
      source_system: 'text', source_tenant: 'text', source_card_id: 'text', source_payload: 'jsonb', created_at: 'timestamptz',
    }, { source_card_type_id: 'text' }, ['id']),
    table('epilaniya_client_bonus_entries', {
      id: 'int8', network_id: 'int8', card_id: 'int8', kind: 'text', amount_minor: 'int8', effective_at: 'timestamptz',
      reason: 'text', source_system: 'text', source_tenant: 'text', source_payload: 'jsonb', created_at: 'timestamptz',
    }, { branch_id: 'int8', actor_id: 'int8', operation_id: 'int8', source_reference: 'text', source_type: 'text' }, ['id']),
    table('epilaniya_bonus_allocations', {
      id: 'int8', network_id: 'int8', client_id: 'int8', branch_id: 'int8',
      sale_id: 'int8', sale_item_id: 'int8', receivable_id: 'int8', card_id: 'int8', entry_id: 'int8',
      amount_minor: 'int8', effective_at: 'timestamptz', operation_id: 'int8',
    }, { visit_id: 'int8', reverses_id: 'int8', refund_item_id: 'int8' }, ['id']),
    table('epilaniya_client_bonus_card_policy', {
      network_id: 'int8', card_type_id: 'text', version: 'int4', name: 'text', source_system: 'text',
      source_tenant: 'text', source_type_id: 'text', effective_at: 'timestamptz', enabled: 'bool', branch_ids: '_int8',
      auto_issue: 'bool', redemption_services: 'text', redemption_goods: 'text', redemption_catalog: 'jsonb', created_at: 'timestamptz',
    }, { card_inactive_days: 'int4', redemption_max_bps: 'int4', accrual_program: 'jsonb' }, ['network_id', 'card_type_id', 'version']),
    table('epilaniya_payroll_bonus_basis', { network_id: 'int8', branch_id: 'int8', scheme_id: 'int8', version: 'int4',
      effective_from: 'date', basis: 'text', actor_id: 'int8', operation_id: 'int8', created_at: 'timestamptz' },
    {}, ['network_id', 'branch_id', 'scheme_id', 'effective_from']),
    table('epilaniya_gift_wheel_gifts', {network_id:'int8',widget_id:'text',operation_key:'text',input_hash:'text',phone:'text',client_id:'int8',lead_id:'int8',code:'text',prize_id:'text',label:'text',after_win_text:'text',issued_at:'timestamptz',expires_at:'timestamptz',state:'text',revision:'int4'}, {}, ['network_id','widget_id','operation_key']),
    { name: 'epilaniya_record_id_seq', kind: 'S' },
  ];
}

function database(rows = readyCatalog()) {
  const queries = [];
  let released = 0;
  let connections = 0;
  const client = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (['BEGIN READ ONLY', 'ROLLBACK'].includes(sql)) return { rows: [] };
      assert.match(sql, /^SELECT /);
      assert.match(sql, /pg_catalog\.pg_constraint/);
      assert.match(sql, /pg_catalog\.to_regclass\(pg_catalog\.quote_ident\(requested.name\)\)/);
      assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|nextval|setval)\b/i);
      assert.deepEqual(params[0].filter(name => name === 'compose_record'), ['compose_record']);
      return { rows };
    },
    release() { released++; },
  };
  const db = {
    registry: { modules: { payroll: { moduleID: '101', table: 'compose_record' }, policy: { moduleID: '102', table: 'compose_record' } } },
    pool: { async connect() { connections++; return client; } },
  };
  return { db, rows, queries, get released() { return released; }, get connections() { return connections; } };
}

test('normal startup and explicit false inspect only catalogs in a read-only transaction', async () => {
  for (const env of [{}, { EPILANIYA_MIGRATE_ON_START: 'false' }]) {
    const fixture = database();
    let calls = 0;
    const before = structuredClone(fixture.rows);
    assert.deepEqual(await prepareDomainSchema(fixture.db, { env, migrate: async () => { calls++; } }), { ready: true, migrated: false });
    assert.equal(calls, 0);
    assert.deepEqual(fixture.queries.map(query => query.sql).filter(sql => !sql.startsWith('SELECT ')), ['BEGIN READ ONLY', 'ROLLBACK']);
    assert.equal(fixture.queries.length, 3);
    assert.equal(fixture.released, 1);
    assert.deepEqual(fixture.rows, before);
    // No query/performance-index inventory is required on an existing DB.
    assert.doesNotMatch(fixture.queries[1].sql, /pg_index|epi_qi_/);
  }
});

test('invalid flag is rejected before migration, DB connection, or readiness', async () => {
  for (const value of ['', '1', '0', 'TRUE', ' false', 'true ', true, null]) {
    const fixture = database();
    await assert.rejects(prepareDomainSchema(fixture.db, { env: { EPILANIYA_MIGRATE_ON_START: value }, migrate: async () => assert.fail('unexpected migration') }), { code: 'INVALID_SCHEMA_STARTUP_FLAG' });
    assert.equal(fixture.connections, 0);
  }
});

test('explicit bootstrap calls the injected migrator once before readiness', async () => {
  const fixture = database([]);
  let calls = 0;
  const result = await prepareDomainSchema(fixture.db, {
    env: { EPILANIYA_MIGRATE_ON_START: 'true' },
    async migrate(db) {
      assert.equal(db, fixture.db);
      assert.equal(fixture.connections, 0);
      calls++;
      fixture.rows.push(...readyCatalog());
    },
  });
  assert.deepEqual(result, { ready: true, migrated: true });
  assert.equal(calls, 1);
});

test('explicit bootstrap requires a migrator and propagates migration failure', async () => {
  const fixture = database();
  const env = { EPILANIYA_MIGRATE_ON_START: 'true' };
  await assert.rejects(prepareDomainSchema(fixture.db, { env }), { code: 'SCHEMA_MIGRATOR_REQUIRED' });
  const failure = new Error('migration failed');
  await assert.rejects(prepareDomainSchema(fixture.db, { env, migrate: async () => { throw failure; } }), candidate => candidate === failure);
  assert.equal(fixture.connections, 0);
});

test('empty DB fails clearly without bootstrap and releases the read-only transaction', async () => {
  const fixture = database([]);
  await assert.rejects(prepareDomainSchema(fixture.db, { env: {}, migrate: async () => assert.fail('unexpected migration') }), failure => {
    assert.equal(failure.code, 'DOMAIN_SCHEMA_NOT_READY');
    assert.match(failure.message, /миграции.*отдельно/);
    assert.ok(failure.details.issues.includes('epilaniya_command_receipts: table'));
    assert.ok(failure.details.issues.includes('epilaniya_record_id_seq: sequence'));
    return true;
  });
  assert.equal(fixture.queries.at(-1).sql, 'ROLLBACK');
  assert.equal(fixture.released, 1);
});

test('readiness rejects incomplete or weakened critical schema', async t => {
  const mutations = {
    'wrong table kind': rows => { rows[0].kind = 'v'; },
    'missing optional column': rows => { delete rows[0].columns.response; },
    'wrong column type': rows => { rows[0].columns.network_id.type = 'text'; },
    'nullable idempotency key': rows => { rows[0].columns.operation_key.notNull = false; },
    'wrong idempotency PK': rows => { rows[0].constraints[0].columns = ['operation_key']; },
    'deferred idempotency PK': rows => { rows[0].constraints[0].deferrable = true; },
    'missing native revision': rows => { delete rows[4].columns.revision; },
    'wrong JSON storage': rows => { rows[4].columns.values.type = 'text'; },
    'missing exclusion': rows => { rows[2].constraints.pop(); },
    'unvalidated interval check': rows => { rows[2].constraints[1].validated = false; },
    'wrong exclusion range boundary': rows => { rows[2].constraints[2].definition = rows[2].constraints[2].definition.replace('[)', '[]'); },
  };
  for (const [name, mutate] of Object.entries(mutations)) await t.test(name, async () => {
    const fixture = database();
    mutate(fixture.rows);
    await assert.rejects(assertDomainSchemaReady(fixture.db), { code: 'DOMAIN_SCHEMA_NOT_READY' });
    assert.equal(fixture.released, 1);
  });
});

test('successful migration cannot hide a schema that is still incomplete', async () => {
  const fixture = database([]);
  await assert.rejects(prepareDomainSchema(fixture.db, { env: { EPILANIYA_MIGRATE_ON_START: 'true' }, migrate: async () => {} }), { code: 'DOMAIN_SCHEMA_NOT_READY' });
});

test('catalog failure propagates and releases the connection', async () => {
  const fixture = database();
  const failure = new Error('catalog unavailable');
  const statements = [];
  fixture.db.pool.connect = async () => ({
    async query(sql) { statements.push(sql); if (sql.startsWith('SELECT ')) throw failure; },
    release() { statements.push('released'); },
  });
  await assert.rejects(assertDomainSchemaReady(fixture.db), candidate => candidate === failure);
  assert.equal(statements.at(-2), 'ROLLBACK');
  assert.equal(statements.at(-1), 'released');
});

test('invalid registry cannot be used as SQL or trigger a connection', async () => {
  const fixture = database();
  fixture.db.registry.modules.payroll.table = 'compose_record; DROP TABLE payroll';
  await assert.rejects(assertDomainSchemaReady(fixture.db), { code: 'INVALID_SCHEMA_REGISTRY' });
  assert.equal(fixture.connections, 0);
});
