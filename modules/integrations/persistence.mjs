import { fail } from './errors.mjs';
import { createIntegrationQueue } from './queue.mjs';

const quote = value => { if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value)) fail('INVALID_QUEUE_TABLE', 'Недопустимое имя таблицы'); return `"${value}"`; };
const normalize = row => row ? { ...row, id: String(row.recordID ?? row.id), attempts: Number(row.attempts ?? 0) } : null;
const fields = row => Object.fromEntries(Object.entries(row).filter(([key]) => !['id', 'recordID', 'module', 'revision', 'createdAt', 'updatedAt', 'ownedBy', '_branchIds'].includes(key)));

/** Adapter to root Transaction. The exact same rows are readable in Corteza. */
export function integrationTransaction(tx) {
  const queue = {
    raw: tx,
    nextId: () => tx.id(),
    async findEventByKey(connectionId, direction, dedupeKey) {
      await tx.lock(`integration-event:${connectionId}:${direction}:${dedupeKey}`);
      const rows = await tx.list('integration_events', { where: { connection_id: connectionId, direction, dedupe_key: dedupeKey }, limit: 2 });
      if (rows.length > 1) fail('INTEGRATION_DUPLICATE_ROWS', 'Ключ события нарушает уникальность');
      return normalize(rows[0]);
    },
    insertEvent: async row => normalize(await tx.create('integration_events', fields(row), { id: row.id ?? row.recordID })),
    getEvent: async id => normalize(await tx.get('integration_events', id, { lock: true, optional: true })),
    updateEvent: async (id, patch) => normalize(await tx.update('integration_events', id, fields(patch))),
    async listEvents({ direction, states, now, limit }) {
      const module = tx.module('integration_events');
      const parameters = [String(module.moduleID), String(tx.registry.namespaceID), direction, states, now];
      const networkFilter = tx.networkId ? ` AND "values"->'network_id'->>0=$${parameters.push(String(tx.networkId))}` : '';
      parameters.push(Math.min(Math.max(Number(limit), 1), 1000));
      const rows = await tx.query(`SELECT id::text AS id FROM ${quote(module.table)}
        WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL
          AND "values"->'direction'->>0=$3 AND "values"->'state'->>0=ANY($4::text[])
          AND CASE WHEN "values"->'state'->>0='claimed'
            THEN COALESCE(NULLIF("values"->'lease_until'->>0,'')::timestamptz,'-infinity'::timestamptz)<=$5::timestamptz
            ELSE COALESCE(NULLIF("values"->'next_attempt_at'->>0,'')::timestamptz,'-infinity'::timestamptz)<=$5::timestamptz END
          ${networkFilter}
        ORDER BY created_at,id LIMIT $${parameters.length} FOR UPDATE SKIP LOCKED`, parameters);
      return Promise.all(rows.rows.map(row => queue.getEvent(row.id)));
    },
  };
  return new Proxy(queue, { get(target, key) { if (key in target) return target[key]; const value = tx[key]; return typeof value === 'function' ? value.bind(tx) : value; }, set(target, key, value) { if (key in target) target[key] = value; else tx[key] = value; return true; } });
}

export function createIntegrationPersistence(database, { actorId = '0', networkId = null } = {}) {
  return Object.freeze({ transaction: fn => database.transaction(tx => fn(integrationTransaction(tx)), { actorId, networkId }) });
}

export function createPersistedIntegrationQueue({ database, adapters, actorId = '0', networkId = null, ...options }) {
  return createIntegrationQueue({ ...options, adapters, store: createIntegrationPersistence(database, { actorId, networkId }), newId: tx => tx.nextId() });
}
