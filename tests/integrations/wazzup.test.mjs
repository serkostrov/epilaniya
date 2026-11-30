import test from 'node:test';
import assert from 'node:assert/strict';
import { createIntegrationQueue } from '../../modules/integrations/queue.mjs';
import { IntegrationError } from '../../modules/integrations/errors.mjs';
import { receiveProviderWebhook } from '../../modules/integrations/http.mjs';
import { createRuntimeAdapterRegistry } from '../../modules/integrations/runtime-adapters.mjs';
import { MemoryStore, configuredConnection, outgoing } from './fixtures.mjs';

const channelId = '8a587536-f1bd-4203-acb0-e898513233c2';
const messageId = 'f66c53a6-957a-46b2-b41b-5a2ef4844bcb';
function runtime(fetchImpl = async () => ({ status: 201, json: async () => ({ messageId }) })) {
  const { connection, env } = configuredConnection();
  Object.assign(connection.settings_json, {
    external_api_base_url: 'https://api.wazzup24.com',
    external_channel_id: channelId,
    webhook_verification_mode: 'bearer',
    endpoints: { 'message.send': '/v3/message' },
  });
  const adapters = createRuntimeAdapterRegistry({ env, fetchImpl });
  return { connection, env, adapters, adapter: adapters.get('wazzup') };
}

test('runtime Wazzup config is explicit and never accepts an arbitrary API host', () => {
  const { connection, adapter } = runtime();
  assert.equal(adapter.status(connection).configured, true);
  connection.settings_json.external_api_base_url = 'https://attacker.example';
  assert.equal(adapter.status(connection).configured, false);
  assert.ok(adapter.status(connection).missing.includes('external_api_base_url'));
});

test('Wazzup send uses the single approved Telegram channel and preserves operation key', async () => {
  const calls = [];
  const { connection, adapter, env } = runtime(async (url, options) => {
    calls.push({ url, options });
    return { status: 201, json: async () => ({ messageId }) };
  });
  const receipt = await adapter.execute(connection, outgoing(), { operationKey: 'same-operation-1' });
  assert.deepEqual(receipt, { status: 'accepted', provider_reference: messageId });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.wazzup24.com/v3/message');
  assert.equal(calls[0].options.headers.authorization, `Bearer ${env.EPILANIYA_WAZZUP_API_TOKEN}`);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    channelId, chatType: 'telegram', phone: '79990000000', text: 'Тестовое сообщение',
    crmMessageId: 'same-operation-1', clearUnanswered: false,
  });
});

test('unknown Wazzup 400, network errors and missing receipts never authorize automatic resend', async () => {
  for (const fetchImpl of [
    async () => ({ status: 400 }),
    async () => { throw new Error('secret transport detail'); },
    async () => ({ status: 201, json: async () => ({}) }),
  ]) {
    const { connection, adapter } = runtime(fetchImpl);
    await assert.rejects(adapter.execute(connection, outgoing(), { operationKey: 'same-operation-1' }), error => error.effect === 'unknown');
  }
});

test('Wazzup webhook requires bearer token and stores a batch atomically with dedupe', async () => {
  const { connection, adapters, env } = runtime();
  const store = new MemoryStore();
  let sequence = 0;
  const queue = createIntegrationQueue({ store, adapters, newId: () => String(++sequence) });
  const rawBody = Buffer.from(JSON.stringify({
    messages: [{ messageId, channelId, chatType: 'telegram', chatId: '12345', isEcho: false, type: 'text', text: 'Здравствуйте', contact: { phone: '79990000000' } }],
    statuses: [{ messageId, timestamp: '2026-09-24T00:00:00Z', status: 'delivered' }],
  }));
  await assert.rejects(queue.receiveInbox({ connection, request: { rawBody, headers: {} } }), { code: 'INVALID_WEBHOOK_AUTHENTICATION' });
  assert.equal(store.events.size, 0);
  const input = { connection, request: { rawBody, headers: { authorization: `Bearer ${env.EPILANIYA_WAZZUP_WEBHOOK_SECRET}` } } };
  const first = await queue.receiveInbox(input);
  assert.equal(first.events.length, 2);
  assert.deepEqual([...store.events.values()].map(event => event.event_kind), ['message.received', 'message.status']);
  assert.equal((await queue.receiveInbox(input)).duplicate, true);
  assert.equal(store.events.size, 2);
  const ping = await queue.receiveInbox({ connection, request: { rawBody: Buffer.from('{"test":true}'), headers: input.request.headers } });
  assert.equal(ping.events.length, 0);
});

test('Wazzup account-wide webhook quarantines unsupported events without blocking supported text', async () => {
  const { connection, adapters, env } = runtime();
  const store = new MemoryStore();
  let sequence = 0;
  const queue = createIntegrationQueue({ store, adapters, newId: () => String(++sequence) });
  const headers = { authorization: `Bearer ${env.EPILANIYA_WAZZUP_WEBHOOK_SECRET}` };
  const rawBody = Buffer.from(JSON.stringify({
    messages: [
      { messageId, channelId, chatType: 'telegram', chatId: '12345', isEcho: false, type: 'text', text: 'Здравствуйте', status: 'inbound' },
      { messageId: 'bot-message-1', channelId: 'a44c376b-a2e6-46c1-9a1b-66a4181aa33f', chatType: 'telegram', chatId: 'bot-chat-1', isEcho: false, type: 'text', text: 'Private bot content' },
      { messageId: 'media-message-1', channelId, chatType: 'telegram', chatId: '12345', isEcho: false, type: 'image', contentUri: 'https://example.test/private-picture.png?token=secret' },
      { messageId: 'echo-message-1', channelId, chatType: 'telegram', chatId: '12345', isEcho: true, type: 'text', text: 'Outgoing from Wazzup' },
    ],
    statuses: [{ messageId: 'edited-message-1', timestamp: '2026-09-24T00:00:00Z', status: 'edited' }],
    channelsUpdates: { channelId: 'a44c376b-a2e6-46c1-9a1b-66a4181aa33f', secretDetail: 'Private section content' },
  }));
  const input = { connection, request: { rawBody, headers } };
  await assert.rejects(queue.receiveInbox({ connection, request: { rawBody, headers: {} } }), { code: 'INVALID_WEBHOOK_AUTHENTICATION' });
  assert.equal(store.events.size, 0);
  const first = await queue.receiveInbox(input);
  assert.equal(first.events.length, 6);
  assert.equal(first.events[0].event_kind, 'message.received');
  const quarantined = first.events.slice(1);
  assert.deepEqual(quarantined.map(event => event.error_code), [
    'WAZZUP_OTHER_CHANNEL', 'WAZZUP_UNSUPPORTED_CONTENT', 'WAZZUP_UNSUPPORTED_DIRECTION', 'WAZZUP_UNSUPPORTED_STATUS', 'WAZZUP_UNSUPPORTED_SECTION',
  ]);
  assert.ok(quarantined.every(event => event.event_kind === 'webhook.quarantined' && event.state === 'failed' && event.attempts === 0 && event.next_attempt_at === null && event.result_json.quarantine.requires_attention));
  assert.equal(quarantined[0].payload_json.payload.source_event_id, 'bot-message-1');
  assert.equal(quarantined[0].payload_json.payload.source_channel_id, 'a44c376b-a2e6-46c1-9a1b-66a4181aa33f');
  assert.equal(quarantined[1].payload_json.payload.source_event_id, 'media-message-1');
  const persisted = JSON.stringify([...store.events.values()]);
  assert.doesNotMatch(persisted, /Private bot content|private-picture|token=secret|Outgoing from Wazzup|Private section content|fixture-secret-never-persist/);
  const replay = await queue.receiveInbox(input);
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.events.map(event => event.id), first.events.map(event => event.id));
  assert.equal(store.events.size, 6);
  const handled = [];
  const run = await queue.runInboxOnce({ workerId: 'worker-1', handle: async (_tx, envelope) => handled.push(envelope.payload.text) });
  assert.equal(run.event.event_kind, 'message.received');
  assert.deepEqual(handled, ['Здравствуйте']);
  assert.deepEqual(await queue.runInboxOnce({ workerId: 'worker-1', handle: async () => assert.fail('quarantine must not be retried') }), { claimed: false });
  assert.equal(store.events.get(first.events[0].id).state, 'done');
});

test('foreign account-wide status exhausts local retries without changing another message', async () => {
  const { connection, adapters, env } = runtime();
  const store = new MemoryStore();
  let sequence = 0;
  let time = Date.parse('2026-09-24T00:00:00Z');
  const queue = createIntegrationQueue({ store, adapters, newId: () => String(++sequence), now: () => new Date(time), retry: { maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 100 } });
  const rawBody = Buffer.from(JSON.stringify({
    messages: [{ messageId, channelId, chatType: 'telegram', chatId: '12345', isEcho: false, type: 'text', text: 'Still process this' }],
    statuses: [{ messageId: 'foreign-message-id', timestamp: '2026-09-24T00:00:00Z', status: 'delivered' }],
  }));
  const result = await queue.receiveInbox({ connection, request: { rawBody, headers: { authorization: `Bearer ${env.EPILANIYA_WAZZUP_WEBHOOK_SECRET}` } } });
  const handle = async (tx, envelope) => {
    if (envelope.kind === 'message.status') throw new IntegrationError('INTEGRATION_OPERATION_UNRESOLVED', 'No matching outbox', { retryable: true });
    await tx.addEffect({ text: envelope.payload.text });
  };
  assert.equal((await queue.runInboxOnce({ workerId: 'worker-1', handle })).event.state, 'done');
  assert.deepEqual(store.effects, [{ text: 'Still process this' }]);
  const firstStatus = await queue.runInboxOnce({ workerId: 'worker-1', handle });
  assert.equal(firstStatus.event.state, 'retry');
  assert.equal(firstStatus.event.error_code, 'INTEGRATION_OPERATION_UNRESOLVED');
  time += 100;
  const finalStatus = await queue.runInboxOnce({ workerId: 'worker-1', handle });
  assert.equal(finalStatus.event.state, 'failed');
  assert.equal(finalStatus.event.attempts, 2);
  assert.equal(finalStatus.event.next_attempt_at, null);
  assert.equal(store.events.get(result.events[0].id).state, 'done');
  assert.deepEqual(store.effects, [{ text: 'Still process this' }]);
  assert.deepEqual(await queue.runInboxOnce({ workerId: 'worker-1', handle }), { claimed: false });
});

test('Wazzup webhook enforces the raw body bound before retaining any event', async () => {
  const { connection, adapters, env } = runtime();
  const store = new MemoryStore();
  const queue = createIntegrationQueue({ store, adapters });
  await assert.rejects(queue.receiveInbox({ connection, request: {
    rawBody: Buffer.alloc(512 * 1024 + 1, 65),
    headers: { authorization: `Bearer ${env.EPILANIYA_WAZZUP_WEBHOOK_SECRET}` },
  } }), { code: 'INVALID_WEBHOOK_REQUEST' });
  assert.equal(store.events.size, 0);
});

test('HTTP webhook receipt identifies quarantined rows that can be read back', async () => {
  const { connection, adapters, env } = runtime();
  connection.provider_id = '900';
  let rows = new Map([
    ['integration_connections/100', structuredClone(connection)],
    ['providers/900', { recordID: '900', network_id: connection.network_id, active: true, adapter_key: 'wazzup' }],
  ]);
  let sequence = 1000;
  const database = { async transaction(fn) {
    const snapshot = structuredClone(rows);
    const tx = {
      id: async () => String(++sequence),
      lock: async () => {},
      get: async (module, id) => structuredClone(rows.get(`${module}/${id}`)),
      list: async (module, { where = {} } = {}) => [...rows.values()].filter(row => row.module === module && Object.entries(where).every(([key, value]) => row[key] === value)).map(row => structuredClone(row)),
      create: async (module, fields, options) => {
        const row = { recordID: options.id, module, ...structuredClone(fields) };
        rows.set(`${module}/${row.recordID}`, row);
        return structuredClone(row);
      },
    };
    try { return await fn(tx); } catch (error) { rows = snapshot; throw error; }
  } };
  const rawBody = Buffer.from(JSON.stringify({ messages: [
    { messageId, channelId, chatType: 'telegram', chatId: '12345', isEcho: false, type: 'text', text: 'Supported' },
    { messageId: 'media-http-1', channelId, chatType: 'telegram', chatId: '12345', isEcho: false, type: 'video', contentUri: 'https://example.test/private-video' },
  ] }));
  const request = { rawBody, headers: { authorization: `Bearer ${env.EPILANIYA_WAZZUP_WEBHOOK_SECRET}` } };
  const receipt = await receiveProviderWebhook({ database, connectionId: '100', request, adapters });
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.processed, false);
  assert.equal(receipt.eventIds.length, 2);
  assert.deepEqual(receipt.quarantinedEventIds, [receipt.eventIds[1]]);
  assert.equal(rows.get(`integration_events/${receipt.quarantinedEventIds[0]}`).payload_json.payload.source_event_id, 'media-http-1');
  assert.equal((await receiveProviderWebhook({ database, connectionId: '100', request, adapters })).duplicate, true);
  assert.equal([...rows.keys()].filter(key => key.startsWith('integration_events/')).length, 2);
});

test('Wazzup mixed batch remains atomic when an existing supported message conflicts', async () => {
  const { connection, adapters, env } = runtime();
  const store = new MemoryStore();
  let sequence = 0;
  const queue = createIntegrationQueue({ store, adapters, newId: () => String(++sequence) });
  const headers = { authorization: `Bearer ${env.EPILANIYA_WAZZUP_WEBHOOK_SECRET}` };
  const textMessage = { messageId, channelId, chatType: 'telegram', chatId: '12345', isEcho: false, type: 'text', text: 'Original' };
  const receive = messages => queue.receiveInbox({ connection, request: { rawBody: Buffer.from(JSON.stringify({ messages })), headers } });
  await receive([textMessage]);
  await assert.rejects(receive([
    { messageId: 'media-message-2', channelId, chatType: 'telegram', chatId: '12345', isEcho: false, type: 'audio', contentUri: 'https://example.test/audio' },
    { ...textMessage, text: 'Changed under same ID' },
  ]), { code: 'INTEGRATION_DEDUPE_CONFLICT' });
  assert.equal(store.events.size, 1);
  assert.equal([...store.events.values()][0].payload_json.payload.text, 'Original');
});


const querySecret = 'test-only-query-secret-32-bytes-minimum';
function queryRuntime() {
  const fixture = runtime();
  fixture.connection.settings_json.webhook_verification_mode = 'query_token';
  fixture.env.EPILANIYA_WAZZUP_WEBHOOK_SECRET = querySecret;
  return fixture;
}

test('Wazzup query token authenticates test:true and ordinary events without a Bearer header', async () => {
  const { connection, adapters } = queryRuntime();
  const store = new MemoryStore();
  let sequence = 0;
  const queue = createIntegrationQueue({ store, adapters, newId: () => String(++sequence) });
  const ping = { rawBody: Buffer.from('{"test":true}'), headers: {}, queryToken: querySecret };
  assert.deepEqual((await queue.receiveInbox({ connection, request: ping })).events, []);
  const request = { ...ping, rawBody: Buffer.from(JSON.stringify({ messages: [
    { messageId, channelId, chatType: 'telegram', chatId: '12345', isEcho: false, type: 'text', text: 'Query authenticated' },
  ] })) };
  assert.equal((await queue.receiveInbox({ connection, request })).events.length, 1);
  assert.equal((await queue.receiveInbox({ connection, request })).duplicate, true);
  assert.ok(!JSON.stringify([...store.events.values()]).includes(querySecret));
});

test('Wazzup auth modes never fall back to the other transport and verify before parsing', async () => {
  const { connection, adapter } = queryRuntime();
  const ping = Buffer.from('{"test":true}');
  const matchingBearer = { authorization: `Bearer ${querySecret}` };
  for (const queryToken of [undefined, '', 'incorrect', [querySecret], querySecret + ' ', 'x'.repeat(querySecret.length)]) {
    await assert.rejects(adapter.verifyWebhook(connection, { rawBody: ping, headers: matchingBearer, queryToken }), { code: 'INVALID_WEBHOOK_AUTHENTICATION' });
  }
  await assert.rejects(adapter.verifyWebhook(connection, { rawBody: Buffer.from('not-json'), queryToken: 'wrong' }), { code: 'INVALID_WEBHOOK_AUTHENTICATION' });
  assert.deepEqual(await adapter.verifyWebhook(connection, { rawBody: ping, headers: { authorization: 'Bearer unrelated-amocrm-key' }, queryToken: querySecret }), []);
  connection.settings_json.webhook_verification_mode = 'bearer';
  await assert.rejects(adapter.verifyWebhook(connection, { rawBody: ping, queryToken: querySecret }), { code: 'INVALID_WEBHOOK_AUTHENTICATION' });
  assert.deepEqual(await adapter.verifyWebhook(connection, { rawBody: ping, headers: matchingBearer, queryToken: 'wrong' }), []);
});

test('Wazzup query mode requires a separate secret of at least 32 bytes', () => {
  const { connection, env, adapter } = queryRuntime();
  assert.equal(adapter.status(connection).configured, true);
  env.EPILANIYA_WAZZUP_WEBHOOK_SECRET = 'x'.repeat(31);
  assert.equal(adapter.status(connection).configured, false);
  env.EPILANIYA_WAZZUP_WEBHOOK_SECRET = 'x'.repeat(32);
  assert.equal(adapter.status(connection).configured, true);
  env.EPILANIYA_WAZZUP_API_TOKEN = env.EPILANIYA_WAZZUP_WEBHOOK_SECRET;
  assert.equal(adapter.status(connection).configured, false);
  env.EPILANIYA_WAZZUP_API_TOKEN = 'different-fixture-api-key';
  connection.settings_json.credentials_env.webhook_secret = connection.settings_json.credentials_env.api_token;
  assert.equal(adapter.status(connection).configured, false);
});

test('Wazzup diagnostic status never returns a registered query secret or query URI', () => {
  const { connection, adapter } = queryRuntime();
  const status = adapter.status(connection);
  assert.equal(status.webhook_url, 'https://crm.test.invalid/api/integrations/webhooks/100');
  assert.ok(!JSON.stringify(status).includes(querySecret));
  connection.settings_json.public_webhook_base_url = `https://crm.test.invalid?token=${querySecret}`;
  const rejected = adapter.status(connection);
  assert.equal(rejected.configured, false);
  assert.equal(rejected.webhook_url, null);
  assert.ok(rejected.missing.includes('public_webhook_base_url'));
  assert.ok(!JSON.stringify(rejected).includes(querySecret));
});


const botChannelId = 'a44c376b-a2e6-46c1-9a1b-66a4181aa33f';
function multiRuntime(fetchImpl) {
  const fixture = runtime(fetchImpl);
  fixture.connection.settings_json.external_channel_ids = [channelId, botChannelId];
  return fixture;
}

test('Wazzup explicit channel allowlist must be nonempty, unique UUIDs and contain the default', () => {
  const { connection, adapter } = multiRuntime();
  assert.equal(adapter.status(connection).configured, true);
  for (const allowed of [[], null, 'all', [botChannelId], [channelId, channelId], [channelId, 'unknown']]) {
    connection.settings_json.external_channel_ids = allowed;
    assert.equal(adapter.status(connection).configured, false);
  }
  delete connection.settings_json.external_channel_ids;
  assert.equal(adapter.status(connection).configured, true); // Existing one-channel configuration.
});

test('Wazzup two channels with the same numeric chat ID yield distinct messenger identities and dedupe', async () => {
  const { connection, adapters, env } = multiRuntime();
  const store = new MemoryStore();
  let sequence = 0;
  const queue = createIntegrationQueue({ store, adapters, newId: () => String(++sequence) });
  const request = { headers: { authorization: `Bearer ${env.EPILANIYA_WAZZUP_WEBHOOK_SECRET}` }, rawBody: Buffer.from(JSON.stringify({ messages: [
    { messageId: 'ordinary-1', channelId, chatType: 'telegram', chatId: '79990000000', isEcho: false, type: 'text', text: 'First', contact: { name: 'Имя из Telegram' } },
    { messageId: 'bot-1', channelId: botChannelId, chatType: 'telegram', chatId: '79990000000', isEcho: false, type: 'text', text: 'Second', contact: { phone: 'invalid 79990000000' } },
  ] })) };
  const first = await queue.receiveInbox({ connection, request });
  const payloads = first.events.map(event => event.payload_json.payload);
  assert.deepEqual(payloads.map(payload => payload.sender_kind), ['messenger', 'messenger']);
  assert.deepEqual(payloads.map(payload => payload.sender), [`wazzup:${channelId}:79990000000`, `wazzup:${botChannelId}:79990000000`]);
  assert.equal(payloads[0].sender_name, 'Имя из Telegram');
  assert.equal(payloads[1].sender_name, undefined);
  assert.notEqual(payloads[0].external_thread_id, payloads[1].external_thread_id);
  assert.equal((await queue.receiveInbox({ connection, request })).duplicate, true);
  assert.equal(store.events.size, 2);
});

test('Wazzup phone identity comes only from valid source contact.phone', async () => {
  const { connection, adapter, env } = multiRuntime();
  const envelopes = await adapter.verifyWebhook(connection, { headers: { authorization: `Bearer ${env.EPILANIYA_WAZZUP_WEBHOOK_SECRET}` }, rawBody: Buffer.from(JSON.stringify({ messages: [
    { messageId: 'phone-1', channelId, chatType: 'telegram', chatId: '42', isEcho: false, type: 'text', text: 'Hi', contact: { phone: '79990000000' } },
  ] })) });
  assert.equal(envelopes[0].payload.sender_kind, 'phone');
  assert.equal(envelopes[0].payload.sender, '+79990000000');
});

test('Wazzup replies stay in the persisted channel/chat despite a different recipient contact', async () => {
  const requests = [];
  const { connection, adapter } = multiRuntime(async (_url, options) => { requests.push(JSON.parse(options.body)); return { status: 201, json: async () => ({ messageId }) }; });
  const envelope = outgoing();
  envelope.payload.external_thread_id = `${botChannelId}:79990000000`;
  envelope.payload.recipient = '+79991234567';
  await adapter.execute(connection, envelope, { operationKey: 'sticky-reply-1' });
  assert.deepEqual(requests[0], { channelId: botChannelId, chatId: '79990000000', chatType: 'telegram', text: envelope.payload.text, crmMessageId: 'sticky-reply-1', clearUnanswered: false });
  for (const externalThreadId of ['unknown:42', 'f66c53a6-957a-46b2-b41b-5a2ef4844bcb:42', `${botChannelId}:`, `${botChannelId}:bad:chat`, 'contact:bad:telegram']) {
    envelope.payload.external_thread_id = externalThreadId;
    await assert.rejects(adapter.execute(connection, envelope, { operationKey: 'invalid-thread' }), { code: 'WAZZUP_THREAD_UNAVAILABLE' });
  }
  delete envelope.payload.external_thread_id;
  await assert.rejects(adapter.execute(connection, envelope, { operationKey: 'missing-thread' }), { code: 'INVALID_INTEGRATION_PAYLOAD' });
  assert.equal(requests.length, 1);
});

test('Wazzup personal text allowlist does not admit groups or leak unsupported content', async () => {
  const { connection, adapter, env } = multiRuntime();
  const envelopes = await adapter.verifyWebhook(connection, { headers: { authorization: `Bearer ${env.EPILANIYA_WAZZUP_WEBHOOK_SECRET}` }, rawBody: Buffer.from(JSON.stringify({ messages: [
    { messageId: 'group-1', channelId: botChannelId, chatType: 'telegroup', chatId: '-10000', isEcho: false, type: 'text', text: 'private-group-text' },
    { messageId: 'media-1', channelId: botChannelId, chatType: 'telegram', chatId: '42', isEcho: false, type: 'image', contentUri: 'https://example.test/private-media?token=private' },
  ] })) });
  assert.deepEqual(envelopes.map(event => event.kind), ['webhook.quarantined', 'webhook.quarantined']);
  assert.doesNotMatch(JSON.stringify(envelopes), /private-group-text|private-media|token=private/);
});

test('Wazzup uncertain multichannel reply stays unresolved without a second provider send', async () => {
  const calls = [];
  const { connection, adapters } = multiRuntime(async (_url, options) => { calls.push(JSON.parse(options.body)); throw new Error('unknown transport result'); });
  const store = new MemoryStore();
  let sequence = 0;
  const queue = createIntegrationQueue({ store, adapters, newId: () => String(++sequence) });
  const envelope = outgoing();
  envelope.payload.external_thread_id = `${botChannelId}:42`;
  await store.transaction(tx => queue.enqueueOutbox(tx, { connection, envelope, operationKey: 'unknown-bot-reply', operationId: '500' }));
  const first = await queue.runOutboxOnce({ workerId: 'worker', getConnection: async () => connection });
  assert.equal(first.event.state, 'unknown_effect');
  assert.equal(calls[0].channelId, botChannelId);
  assert.equal(calls[0].chatId, '42');
  assert.deepEqual(await queue.runOutboxOnce({ workerId: 'worker', getConnection: async () => connection }), { claimed: false });
  assert.equal(calls.length, 1);
});
