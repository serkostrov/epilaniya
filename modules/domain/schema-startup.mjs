// Startup inspects schema only. Bootstrap is a separate, explicit decision.
const columns = (required, optional = {}) => Object.fromEntries([
  ...Object.entries(required).map(([name, type]) => [name, { type, notNull: true }]),
  ...Object.entries(optional).map(([name, type]) => [name, { type, notNull: false }]),
]);

const DOMAIN_TABLES = {
  epilaniya_gift_wheel_gifts: {
    columns: columns({network_id:'int8',widget_id:'text',operation_key:'text',input_hash:'text',phone:'text',client_id:'int8',lead_id:'int8',code:'text',prize_id:'text',label:'text',after_win_text:'text',issued_at:'timestamptz',expires_at:'timestamptz',state:'text',revision:'int4'}),
    primaryKey: ['network_id','widget_id','operation_key'],
  },
  epilaniya_command_receipts: {
    columns: columns({ network_id: 'int8', operation_key: 'text', actor_id: 'int8', command: 'text', request_hash: 'text', created_at: 'timestamptz' }, { operation_id: 'int8', status: 'int4', response: 'jsonb' }),
    primaryKey: ['network_id', 'operation_key'],
  },
  epilaniya_access_changes: {
    columns: columns({ id: 'int8', network_id: 'int8', actor_id: 'int8', request: 'jsonb', state: 'text', attempts: 'int4', next_attempt_at: 'timestamptz', created_at: 'timestamptz', updated_at: 'timestamptz' }, { result: 'jsonb', error: 'jsonb' }),
    primaryKey: ['id'],
  },
  epilaniya_slot_locks: {
    columns: columns({ reservation_id: 'int8', network_id: 'int8', branch_id: 'int8', resource_key: 'text', starts_at: 'timestamptz', ends_at: 'timestamptz' }, { hold_expires_at: 'timestamptz' }),
    primaryKey: ['reservation_id'],
  },
  epilaniya_sipout_cdr_cursors: {
    columns: columns({ network_id: 'int8', connection_id: 'int8', config_hash: 'text', cursor_at: 'timestamptz', next_poll_at: 'timestamptz', last_error: 'text', unmapped_count: 'int4', updated_at: 'timestamptz' }, { lease_token: 'text', lease_until: 'timestamptz', last_unmapped_at: 'timestamptz' }),
    primaryKey: ['network_id', 'connection_id'],
  },
  epilaniya_call_recordings: {
    columns: columns({ network_id: 'int8', call_id: 'int8', lead_id: 'int8', audio: 'bytea', created_at: 'timestamptz' }, { branch_id: 'int8' }),
    primaryKey: ['network_id', 'call_id'],
  },
  epilaniya_report_trace: {
    columns: columns({ network_id: 'int8', run_id: 'int8', policy_id: 'int8', source_entity: 'text', source_record_id: 'int8', payload: 'jsonb' }),
    primaryKey: ['network_id', 'run_id', 'policy_id', 'source_entity', 'source_record_id'],
  },
  epilaniya_client_bonus_cards: {
    columns: columns({
      id: 'int8', network_id: 'int8', client_id: 'int8', type: 'text', name: 'text', status: 'text',
      source_system: 'text', source_tenant: 'text', source_card_id: 'text', source_payload: 'jsonb', created_at: 'timestamptz',
    }, { source_card_type_id: 'text' }),
    primaryKey: ['id'],
  },
  epilaniya_client_bonus_entries: {
    columns: columns({
      id: 'int8', network_id: 'int8', card_id: 'int8', kind: 'text', amount_minor: 'int8',
      effective_at: 'timestamptz', reason: 'text', source_system: 'text', source_tenant: 'text',
      source_payload: 'jsonb', created_at: 'timestamptz',
    }, { branch_id: 'int8', actor_id: 'int8', operation_id: 'int8', source_reference: 'text', source_type: 'text' }),
    primaryKey: ['id'],
  },
  epilaniya_bonus_allocations: {
    columns: columns({
      id: 'int8', network_id: 'int8', client_id: 'int8', branch_id: 'int8',
      sale_id: 'int8', sale_item_id: 'int8', receivable_id: 'int8', card_id: 'int8', entry_id: 'int8',
      amount_minor: 'int8', effective_at: 'timestamptz', operation_id: 'int8',
    }, { visit_id: 'int8', reverses_id: 'int8', refund_item_id: 'int8' }),
    primaryKey: ['id'],
  },
  epilaniya_client_bonus_card_policy: {
    columns: columns({
      network_id: 'int8', card_type_id: 'text', version: 'int4', name: 'text', source_system: 'text',
      source_tenant: 'text', source_type_id: 'text', effective_at: 'timestamptz', enabled: 'bool', branch_ids: '_int8',
      auto_issue: 'bool', redemption_services: 'text', redemption_goods: 'text', redemption_catalog: 'jsonb', created_at: 'timestamptz',
    }, { card_inactive_days: 'int4', redemption_max_bps: 'int4', accrual_program: 'jsonb' }),
    primaryKey: ['network_id', 'card_type_id', 'version'],
  },
  epilaniya_payroll_bonus_basis: {
    columns: columns({ network_id: 'int8', branch_id: 'int8', scheme_id: 'int8', version: 'int4',
      effective_from: 'date', basis: 'text', actor_id: 'int8', operation_id: 'int8', created_at: 'timestamptz' }),
    primaryKey: ['network_id', 'branch_id', 'scheme_id', 'effective_from'],
  },
};

// to_regclass follows the same search_path as the runtime's unqualified queries.
// Every relation name is a bound parameter, including names from the registry.
const INSPECT_SCHEMA = `SELECT requested.name, relation.relkind AS kind,
  COALESCE((SELECT jsonb_object_agg(attribute.attname, jsonb_build_object(
    'type', datatype.typname, 'notNull', attribute.attnotnull))
    FROM pg_catalog.pg_attribute attribute
    JOIN pg_catalog.pg_type datatype ON datatype.oid=attribute.atttypid
    WHERE attribute.attrelid=relation.oid AND attribute.attnum>0 AND NOT attribute.attisdropped), '{}'::jsonb) AS columns,
  COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'type', constraint_row.contype, 'validated', constraint_row.convalidated,
    'deferrable', constraint_row.condeferrable,
    'columns', ARRAY(SELECT attribute.attname FROM unnest(constraint_row.conkey) WITH ORDINALITY key(attnum, position)
      LEFT JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid=relation.oid AND attribute.attnum=key.attnum ORDER BY key.position),
    'definition', pg_catalog.pg_get_constraintdef(constraint_row.oid)))
    FROM pg_catalog.pg_constraint constraint_row WHERE constraint_row.conrelid=relation.oid), '[]'::jsonb) AS constraints
  FROM unnest($1::text[]) requested(name)
  LEFT JOIN pg_catalog.pg_class relation ON relation.oid=pg_catalog.to_regclass(pg_catalog.quote_ident(requested.name))`;

function error(code, message, details) {
  return Object.assign(new Error(message), { code, details });
}

function migrationEnabled(env) {
  const value = env.EPILANIYA_MIGRATE_ON_START;
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  throw error('INVALID_SCHEMA_STARTUP_FLAG', 'EPILANIYA_MIGRATE_ON_START должен быть true или false.');
}

function requirements(registry) {
  if (!registry?.modules || typeof registry.modules !== 'object') {
    throw error('INVALID_SCHEMA_REGISTRY', 'Для проверки схемы нужен registry текущего окружения.');
  }
  const result = structuredClone(DOMAIN_TABLES);
  for (const module of Object.values(registry.modules)) {
    if (!module || typeof module !== 'object') {
      throw error('INVALID_SCHEMA_REGISTRY', 'В registry обнаружено некорректное описание модуля.');
    }
    if (!module.moduleID) continue;
    if (typeof module.table !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(module.table)) {
      throw error('INVALID_SCHEMA_REGISTRY', 'В registry нет допустимой таблицы подготовленного модуля.');
    }
    result[module.table] ??= {
      // Corteza owns native numeric column types; require the columns without
      // imposing a narrower type than its DAL mapping. JSON storage is fixed.
      columns: Object.fromEntries(['id', 'rel_module', 'rel_namespace', 'revision', 'meta', 'owned_by', 'created_at', 'created_by', 'updated_at', 'updated_by', 'deleted_at', 'deleted_by', 'values']
        .map(name => [name, name === 'values' ? { type: 'jsonb' } : {}])),
    };
  }
  return result;
}

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const compact = definition => String(definition).replace(/[\s"]/g, '').toLowerCase();

function missingSchema(expected, rows) {
  const actual = new Map(rows.map(row => [row.name, row]));
  const issues = [];
  if (actual.get('epilaniya_record_id_seq')?.kind !== 'S') issues.push('epilaniya_record_id_seq: sequence');
  for (const [name, table] of Object.entries(expected)) {
    const found = actual.get(name);
    if (!found || !['r', 'p'].includes(found.kind)) {
      issues.push(`${name}: table`);
      continue;
    }
    for (const [column, required] of Object.entries(table.columns)) {
      const value = found.columns?.[column];
      if (!value || (required.type && value.type !== required.type) || (required.notNull && !value.notNull)) {
        issues.push(`${name}.${column}: column/type/nullability`);
      }
    }
    if (table.primaryKey && !found.constraints?.some(item => item.type === 'p' && item.validated && !item.deferrable && same(item.columns, table.primaryKey))) {
      issues.push(`${name}: primary key (${table.primaryKey.join(', ')})`);
    }
    if (name === 'epilaniya_slot_locks') {
      const constraints = found.constraints ?? [];
      if (!constraints.some(item => item.type === 'c' && item.validated && compact(item.definition) === 'check((starts_at<ends_at))')) {
        issues.push(`${name}: starts_at < ends_at constraint`);
      }
      if (!constraints.some(item => item.type === 'x' && item.validated && !item.deferrable &&
        compact(item.definition) === "excludeusinggist(network_idwith=,resource_keywith=,tstzrange(starts_at,ends_at,'[)'::text)with&&)")) {
        issues.push(`${name}: non-overlap exclusion constraint`);
      }
    }
  }
  return issues;
}

/** Does not inspect business rows, update configuration, or require DDL rights. */
export async function assertDomainSchemaReady(db) {
  const expected = requirements(db.registry);
  const client = await db.pool.connect();
  let transaction = false;
  try {
    await client.query('BEGIN READ ONLY');
    transaction = true;
    const { rows } = await client.query(INSPECT_SCHEMA, [[...Object.keys(expected), 'epilaniya_record_id_seq']]);
    const issues = missingSchema(expected, rows);
    if (issues.length) {
      throw error('DOMAIN_SCHEMA_NOT_READY', 'Схема БД не готова. Примените миграции выбранного релиза отдельно от запуска сервера.', { issues });
    }
    return { ready: true };
  } finally {
    try { if (transaction) await client.query('ROLLBACK'); }
    finally { client.release(); }
  }
}

/** The caller supplies migrate explicitly; no import can bootstrap the DB. */
export async function prepareDomainSchema(db, { env = process.env, migrate } = {}) {
  const enabled = migrationEnabled(env);
  if (enabled) {
    if (typeof migrate !== 'function') throw error('SCHEMA_MIGRATOR_REQUIRED', 'Для явного bootstrap нужна функция migrate.');
    await migrate(db);
  }
  await assertDomainSchemaReady(db);
  return { ready: true, migrated: enabled };
}
