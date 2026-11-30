import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createAdapterRegistry, createPersistedIntegrationQueue, integrationTransaction } from '../../modules/integrations/index.mjs';
import { configuredConnection, incoming, outgoing } from './fixtures.mjs';
import { integrationHandlers } from '../../modules/integrations/workflows.mjs';
import { Engine } from '../../modules/domain/engine.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('native PostgreSQL codec, dedupe, worker leases and rollback with the root store', { skip: process.env.EPILANIYA_LIVE_TESTS !== '1' }, async () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(root, '.runtime/test-fixture.json'), 'utf8'));
  const { Database } = await import('../../modules/domain/store.mjs');
  const db = new Database();
  const unique = `queue-${randomUUID()}`;
  let networkId;
  let connectionId;
  let providerId;
  const { connection: template, env } = configuredConnection();
  let externalCalls = 0;
  let time = Date.now();
  const adapters = createAdapterRegistry({ env, implementations: { wazzup: {
    execute: async () => { externalCalls++; return { status: 'accepted', provider_reference: `mock-${unique}` }; },
    verifyWebhook: async ({ rawBody, headers }) => ({ verified: headers['x-test-signature'] === 'fixture-signature', envelope: JSON.parse(rawBody.toString()) }),
    reconcile: async () => ({ outcome: 'unknown' }),
  } } });
  try {
    const existing = await db.transaction(tx => tx.get('networks', fixture.networkId), { actorId: fixture.adminId, networkId: fixture.networkId });
    assert.match(existing.name, /test|тест/i, 'live integration checks must start from an explicit test fixture');
    networkId = (await db.transaction(tx => tx.create('networks', { code: unique, name: `TEST — Integration persistence ${unique}`, base_currency: 'RUB', timezone: 'Europe/Moscow', active: true }), { actorId: fixture.adminId })).recordID;
    const scope = { actorId: fixture.adminId, networkId };
    await db.transaction(async tx => {
      providerId = (await tx.create('providers', { code: unique, name: 'TEST — Wazzup mock', kind: 'messaging', adapter_key: 'wazzup', capabilities_json: { mocked: true }, active: true })).recordID;
      const data = { ...template, network_id: networkId, name: `TEST — Queue ${unique}`, provider_id: providerId, external_account_id: unique, settings_json: { ...template.settings_json, external_account_id: unique } };
      delete data.id; delete data.adapter_key;
      connectionId = (await tx.create('integration_connections', data)).recordID;
    }, scope);
    const getConnection = async () => db.transaction(async tx => ({ ...await tx.get('integration_connections', connectionId), adapter_key: 'wazzup' }), scope);
    const connection = await getConnection();
    const buildQueue = () => createPersistedIntegrationQueue({ database: db, adapters, ...scope, now: () => new Date(time), leaseMs: 1000, retry: { baseDelayMs: 1, maxDelayMs: 10, maxAttempts: 3 } });
    let queue = buildQueue();
    const enqueue = key => db.transaction(tx => queue.enqueueOutbox(integrationTransaction(tx), { connection, envelope: outgoing({ event_id: key }), operationKey: key }), scope);

    await assert.rejects(db.transaction(async tx => { await queue.enqueueOutbox(integrationTransaction(tx), { connection, envelope: outgoing(), operationKey: `${unique}-rolled-back` }); throw new Error('test domain failure'); }, scope));
    assert.equal((await db.transaction(tx => tx.list('integration_events', { where: { connection_id: connectionId } }), scope)).length, 0);

    const [first, second] = await Promise.all([enqueue(`${unique}-one`), enqueue(`${unique}-one`)]);
    assert.equal(first.event.id, second.event.id);
    assert.equal([first, second].filter(result => result.duplicate).length, 1);
    const outcomes = await Promise.all([queue.runOutboxOnce({ workerId: 'live-a', getConnection }), queue.runOutboxOnce({ workerId: 'live-b', getConnection })]);
    assert.equal(outcomes.filter(result => result.claimed).length, 1);
    assert.equal(externalCalls, 1);
    const stored = await db.transaction(tx => tx.get('integration_events', first.event.id), scope);
    assert.equal(stored.state, 'done');
    assert.equal(stored.attempts, '1');
    assert.equal(stored.payload_json.kind, 'message.send');
    assert.equal(stored.result_json.receipt.status, 'accepted');
    await db.transaction(async tx => {
      const table = tx.module('integration_events').table;
      assert.match(table, /^[a-zA-Z_][a-zA-Z0-9_]*$/);
      const row = (await tx.query(`SELECT "values" FROM "${table}" WHERE id=$1`, [first.event.id])).rows[0];
      assert.equal(Array.isArray(row.values.payload_json), true);
      assert.equal(JSON.parse(row.values.payload_json[0]).version, 1);
    }, scope);

    const crashed = await enqueue(`${unique}-crash`);
    await db.transaction(tx => tx.update('integration_events', crashed.event.id, { state: 'claimed', attempts: 1, lease_until: new Date(time - 1).toISOString() }), scope);
    queue = buildQueue(); // Fresh executor only sees persisted DB state.
    await queue.runOutboxOnce({ workerId: 'after-restart', getConnection });
    assert.equal(externalCalls, 1);
    assert.equal((await db.transaction(tx => tx.get('integration_events', crashed.event.id), scope)).state, 'unknown_effect');
    await queue.reconcile(crashed.event.id, { workerId: 'test-checker', resolve: async () => ({ outcome: 'not_applied', evidence: { source: 'test-only mock lookup', checked_at: new Date(time).toISOString() } }) });
    time += 10;
    assert.equal((await queue.runOutboxOnce({ workerId: 'after-proof', getConnection })).event.state, 'done');
    assert.equal(externalCalls, 2);

    const clientId = (await db.transaction(tx => tx.create('clients', { full_name: `TEST — inbox ${unique}`, active: true }), scope)).recordID;
    const input = { connection, request: { rawBody: Buffer.from(JSON.stringify(incoming({ event_id: `${unique}-incoming` }))), headers: { 'x-test-signature': 'fixture-signature' } } };
    const inbox = await queue.receiveInbox(input);
    assert.equal((await queue.receiveInbox(input)).duplicate, true);
    const failed = await queue.runInboxOnce({ workerId: 'inbox-failed', handle: async tx => { await tx.update('clients', clientId, { note: 'must-roll-back' }); throw new Error('test rollback'); } });
    assert.equal(failed.event.state, 'retry');
    assert.notEqual((await db.transaction(tx => tx.get('clients', clientId), scope)).note, 'must-roll-back');
    time += 10;
    const accepted = await queue.runInboxOnce({ workerId: 'inbox-ok', handle: tx => tx.update('clients', clientId, { note: 'test-committed' }) });
    assert.equal(accepted.event.state, 'done');
    assert.equal((await db.transaction(tx => tx.get('clients', clientId), scope)).note, 'test-committed');
    assert.equal((await db.transaction(tx => tx.get('integration_events', inbox.event.id), scope)).result_json.queue.authenticated, true);

    // Actual worker path: Engine + WF17, not queue.runInboxOnce. A failed
    // attempt must advance the persisted counter so worker derives a new key.
    const providerReference = `late-reference-${unique}`;
    const delayed = await queue.receiveInbox({ connection, request: { rawBody: Buffer.from(JSON.stringify(incoming({ event_id: `delayed-${unique}`, payload: { provider_message_id: providerReference, state: 'delivered' } }))), headers: { 'x-test-signature': 'fixture-signature' } } });
    await db.transaction(tx => tx.update('integration_events', delayed.event.id, { next_attempt_at: new Date(Date.now() - 1000).toISOString() }), scope);
    const engine = new Engine(db, integrationHandlers);
    const request = { networkId, eventId: delayed.event.id };
    const firstKey = `inbox:${delayed.event.id}:1`;
    const failure = await engine.execute('WF-17', fixture.adminId, request, firstKey);
    assert.equal(failure.status, 200);
    assert.equal(failure.body.result.state, 'retry');
    assert.equal(failure.body.result.errorCode, 'INTEGRATION_OPERATION_UNRESOLVED');
    assert.equal((await db.transaction(tx => tx.get('integration_events', delayed.event.id), scope)).attempts, '1');
    assert.equal((await engine.execute('WF-17', fixture.adminId, request, firstKey)).replayed, true);
    const message = await db.transaction(async tx => {
      const thread = await tx.create('communication_threads', { client_id: clientId, connection_id: connectionId, channel_code: 'telegram', external_thread_id: `late-thread-${unique}` });
      const row = await tx.create('messages', { thread_id: thread.recordID, client_id: clientId, direction: 'out', text: 'TEST — delayed receipt', occurred_at: new Date().toISOString(), state: 'queued' });
      const outbox = await queue.enqueueOutbox(integrationTransaction(tx), { connection, envelope: outgoing({ event_id: `late-outbox-${unique}`, payload: { message_id: row.recordID, thread_id: thread.recordID, client_id: clientId, channel_code: 'telegram', recipient: '+79990000000', text: row.text } }), operationKey: `late-outbox-${unique}` });
      await tx.update('integration_events', outbox.event.id, { state: 'done', result_json: { ...outbox.event.result_json, receipt: { status: 'accepted', provider_reference: providerReference } } });
      await tx.update('integration_events', delayed.event.id, { next_attempt_at: new Date(Date.now() - 1000).toISOString() });
      return row;
    }, scope);
    const success = await engine.execute('WF-17', fixture.adminId, request, `inbox:${delayed.event.id}:2`);
    assert.equal(success.status, 200);
    assert.equal(success.body.result.message.recordID, message.recordID);
    assert.equal((await db.transaction(tx => tx.get('messages', message.recordID), scope)).state, 'delivered');
    const final = await db.transaction(tx => tx.get('integration_events', delayed.event.id), scope);
    assert.equal(final.state, 'done');
    assert.equal(final.attempts, '2');
  } finally {
    if (networkId) await db.transaction(async tx => {
      if (connectionId) await tx.update('integration_connections', connectionId, { enabled: false });
      if (providerId) await tx.update('providers', providerId, { active: false });
      await tx.update('networks', networkId, { active: false });
    }, { actorId: fixture.adminId, networkId });
    await db.close();
  }
});
