import { CONNECTION_TEMPLATES, createAdapterRegistry, createIntegrationQueue } from '../../modules/integrations/index.mjs';

// Test-only transactional store. Production supplies PostgreSQL hooks.
export class MemoryStore {
  constructor() { this.events = new Map(); this.effects = []; this.wait = Promise.resolve(); }
  transaction(fn) {
    const execute = async () => {
      const snapshot = structuredClone({ events: this.events, effects: this.effects });
      const tx = {
        findEventByKey: async (connectionId, direction, key) => structuredClone([...this.events.values()].find(row => row.connection_id === connectionId && row.direction === direction && row.dedupe_key === key) ?? null),
        insertEvent: async row => { if ([...this.events.values()].some(existing => existing.connection_id === row.connection_id && existing.direction === row.direction && existing.dedupe_key === row.dedupe_key)) throw new Error('duplicate queue key'); this.events.set(row.id, structuredClone(row)); return structuredClone(row); },
        getEvent: async id => structuredClone(this.events.get(id) ?? null),
        updateEvent: async (id, patch) => { const row = { ...this.events.get(id), ...structuredClone(patch) }; this.events.set(id, row); return structuredClone(row); },
        listEvents: async ({ direction, states, now, limit }) => [...this.events.values()].filter(row => row.direction === direction && states.includes(row.state) && (row.state === 'claimed' ? !row.lease_until || Date.parse(row.lease_until) <= Date.parse(now) : !row.next_attempt_at || Date.parse(row.next_attempt_at) <= Date.parse(now))).slice(0, limit).map(row => structuredClone(row)),
        addEffect: async effect => this.effects.push(structuredClone(effect)),
      };
      try { return await fn(tx); } catch (error) { this.events = snapshot.events; this.effects = snapshot.effects; throw error; }
    };
    const result = this.wait.then(execute);
    this.wait = result.catch(() => {});
    return result;
  }
}

export function configuredConnection(key = 'wazzup') {
  const connection = structuredClone(CONNECTION_TEMPLATES[key]);
  Object.assign(connection, { id: '100', network_id: '10', enabled: true, external_account_id: 'test-account', channel_codes_json: ['telegram'] });
  Object.assign(connection.settings_json, { external_api_base_url: 'https://provider.test.invalid', public_webhook_base_url: 'https://crm.test.invalid', external_account_id: 'test-account', external_channel_id: 'test-channel', webhook_verification_mode: 'test-only', timeout_ms: 200 });
  for (const operation of Object.keys(connection.settings_json.endpoints)) connection.settings_json.endpoints[operation] = `/${operation.replace('.', '/')}`;
  const env = Object.fromEntries(Object.values(connection.settings_json.credentials_env).map(ref => [ref, 'fixture-secret-never-persist']));
  return { connection, env };
}

export function outgoing(overrides = {}) {
  return { version: 1, event_id: 'out-event-1', kind: 'message.send', occurred_at: '2026-09-11T00:00:00Z', payload: { thread_id: '200', external_thread_id: 'contact:301:telegram', client_id: '300', channel_code: 'telegram', recipient: '+79990000000', text: 'Тестовое сообщение' }, ...overrides };
}
export function incoming(overrides = {}) {
  return { version: 1, event_id: 'provider-event-1', kind: 'message.status', occurred_at: '2026-09-11T00:00:00Z', payload: { provider_message_id: 'message-1', state: 'delivered' }, ...overrides };
}
export function testRuntime({ implementation = {}, policy = {}, leaseMs = 500, store = new MemoryStore(), key = 'wazzup' } = {}) {
  const { connection, env } = configuredConnection(key);
  const calls = [];
  const plugin = {
    execute: async request => { calls.push(request.operationKey); return { status: 'accepted', provider_reference: 'provider-ref-1' }; },
    verifyWebhook: async ({ rawBody, headers }) => ({ verified: headers['x-test-signature'] === 'fixture-signature', envelope: JSON.parse(rawBody.toString()) }),
    reconcile: async () => ({ outcome: 'unknown' }),
    ...implementation,
  };
  const adapters = createAdapterRegistry({ implementations: { [key]: plugin }, env });
  let time = Date.parse('2026-09-11T00:00:00Z');
  let sequence = store.events.size;
  const queue = createIntegrationQueue({ store, adapters, now: () => new Date(time), newId: () => String(++sequence), leaseMs, retry: { baseDelayMs: 100, maxDelayMs: 1000, ...policy } });
  return { store, queue, adapters, connection, env, calls, advance: ms => { time += ms; }, now: () => new Date(time).toISOString(), input: (envelope = outgoing(), operationKey = 'operation-1') => ({ connection, envelope, operationKey, operationId: '500' }), enqueue: (envelope = outgoing(), operationKey = 'operation-1') => store.transaction(tx => queue.enqueueOutbox(tx, { connection, envelope, operationKey, operationId: '500' })), receive: (envelope = incoming(), signature = 'fixture-signature') => queue.receiveInbox({ connection, request: { rawBody: Buffer.from(JSON.stringify(envelope)), headers: { 'x-test-signature': signature } } }), run: workerId => queue.runOutboxOnce({ workerId, getConnection: async () => connection }) };
}
