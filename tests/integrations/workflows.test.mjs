import test from 'node:test';
import assert from 'node:assert/strict';
import { integrationHandlers, applyProviderReceipt, renderMessageTemplate } from '../../modules/integrations/workflows.mjs';
import { createAdapterRegistry, createIntegrationQueue } from '../../modules/integrations/index.mjs';
import { configuredConnection, incoming, outgoing } from './fixtures.mjs';
import { createRuntimeAdapterRegistry } from '../../modules/integrations/runtime-adapters.mjs';

class DomainFixture {
  constructor() { this.networkId = '10'; this.operationId = '700'; this.actorId = '11'; this.rows = new Map(); this.sequence = 1000; }
  async lock() {}
  async query(sql) {
    this.savepoints ??= new Map();
    if (sql.startsWith('SAVEPOINT ')) this.savepoints.set(sql.slice(10), structuredClone(this.rows));
    else if (sql.startsWith('ROLLBACK TO SAVEPOINT ')) this.rows = structuredClone(this.savepoints.get(sql.slice(22)));
    else if (sql.startsWith('RELEASE SAVEPOINT ')) this.savepoints.delete(sql.slice(18));
    else throw new Error(`Unsupported test SQL: ${sql}`);
    return { rows: [], rowCount: 0 };
  }
  async id() { return String(++this.sequence); }
  async get(module, id, options = {}) { const row = this.rows.get(`${module}/${id}`); if (!row && !options.optional) throw new Error(`Missing ${module}/${id}`); return structuredClone(row ?? null); }
  async list(module, { where = {}, limit = 1000 } = {}) { return [...this.rows.values()].filter(row => row.module === module && Object.entries(where).every(([key, value]) => String(row[key]) === String(value))).slice(0, limit).map(row => structuredClone(row)); }
  async create(module, data, options = {}) { const row = { recordID: options.id ?? await this.id(), network_id: this.networkId, module, ...structuredClone(data) }; this.rows.set(`${module}/${row.recordID}`, row); return structuredClone(row); }
  async update(module, id, patch) { const row = { ...await this.get(module, id), ...structuredClone(patch) }; this.rows.set(`${module}/${id}`, row); return structuredClone(row); }
  async audit() {}
  async transaction(fn) { const before = structuredClone(this.rows); try { return await fn(this); } catch (error) { this.rows = before; throw error; } }
}

async function setup(key = 'wazzup') {
  const tx = new DomainFixture();
  const { connection, env } = configuredConnection(key);
  const adapter = { execute: async () => ({ status: 'accepted', provider_reference: 'external-1' }), verifyWebhook: async () => ({ verified: false }), reconcile: async () => ({ outcome: 'unknown' }) };
  const adapters = createAdapterRegistry({ implementations: { [key]: adapter }, env });
  const queue = createIntegrationQueue({ store: { transaction: fn => tx.transaction(fn) }, adapters, newId: queueTx => queueTx.nextId() });
  await tx.create('providers', { adapter_key: key, active: true }, { id: '900' });
  await tx.create('integration_connections', { ...connection, provider_id: '900', branch_ids: ['20'] }, { id: '100' });
  await tx.create('clients', { active: true, files: ['600'] }, { id: '300' });
  await tx.create('client_contacts', { client_id: '300', kind: 'phone', normalized_value: '+79990000000', raw_value: '+79990000000', active: true }, { id: '301' });
  await tx.create('communication_threads', { client_id: '300', connection_id: '100', channel_code: 'telegram', external_thread_id: 'thread-external' }, { id: '200' });
  await tx.create('networks', { base_currency: 'RUB' }, { id: '10' });
  await tx.create('employees', { user_id: '11', status: 'active' }, { id: '400' });
  const actor = { id: '11', networkId: '10', employeeId: '400', branches: ['20'], roles: ['owner'], roleIds: [], superuser: true };
  const ctx = { key: 'integration-operation-1', queue, integrationAdapters: adapters };
  return { tx, actor, ctx, connection, request: { networkId: '10', connectionId: '100', branchId: '20', clientId: '300', contactId: '301', threadId: '200', mode: 'message', text: 'Тест' } };
}

async function inbound(tx, envelope, id = undefined) {
  return tx.create('integration_events', { connection_id: '100', direction: 'in', event_kind: envelope.kind, payload_json: envelope, state: 'pending', attempts: '0', result_json: { queue: { authenticated: true } } }, id ? { id } : {});
}

// Generic workflow fixtures represent a legacy messaging adapter, not Wazzup's
// current wire contract. Wazzup cases below always use the real decoder.
async function legacyInbound(tx, envelope, id) {
  if (envelope.kind === 'message.received') await tx.update('providers', '900', { adapter_key: 'legacy_messaging_fixture' });
  return inbound(tx, envelope, id);
}

async function configureIncoming(tx, { branchId = '20', sourceId = '500', initialStageId = '501' } = {}) {
  const connection = await tx.get('integration_connections', '100');
  await tx.update('integration_connections', '100', { settings_json: { ...connection.settings_json, business_defaults: { message_branch_id: branchId, message_source_id: sourceId } } });
  await tx.create('branches', { active: true }, { id: branchId });
  await tx.create('channels', { active: true }, { id: sourceId });
  await tx.create('lifecycle_states', { entity_kind: 'lead', name: 'Входящие', code: 'incoming', active: true, is_initial: true, is_terminal: false }, { id: initialStageId });
}

async function processIncoming(tx, actor, ctx, payload, eventId) {
  const event = await legacyInbound(tx, incoming({ event_id: eventId, kind: 'message.received', payload }));
  return integrationHandlers['WF-17'](tx, actor, { eventId: event.recordID }, ctx);
}

test('WF17 configured check returns explicit false for disabled providers', async () => {
  const { tx, actor, ctx } = await setup();
  await tx.update('integration_connections', '100', { enabled: false });
  const result = await integrationHandlers['WF-17'](tx, actor, { action: 'check', connectionId: '100' }, ctx);
  assert.equal(result.configured, false);
  assert.equal(result.code, 'INTEGRATION_NOT_CONFIGURED');
});

test('WF18 disabled integration rejects before creating communication facts', async () => {
  const { tx, actor, ctx, request } = await setup();
  await tx.update('integration_connections', '100', { enabled: false });
  await assert.rejects(integrationHandlers['WF-18'](tx, actor, request, ctx), { code: 'INTEGRATION_NOT_CONFIGURED' });
  assert.equal((await tx.list('messages')).length, 0);
  assert.equal((await tx.list('integration_events')).length, 0);
});

test('WF18 queues a message and stores its outbox relation without delivery claims', async () => {
  const { tx, actor, ctx, request } = await setup();
  const result = await integrationHandlers['WF-18'](tx, actor, { ...request, attachmentIds: ['600'] }, ctx);
  assert.equal(result.state, 'queued');
  assert.equal(result.message.state, 'queued');
  const event = await tx.get('integration_events', result.eventId);
  assert.equal(event.payload_json.payload.recipient, '+79990000000');
  assert.equal(event.payload_json.payload.message_id, result.message.recordID);
  assert.equal(event.network_id, '10');
  assert.equal(event.operation_id, '700');
});

test('WF18 refuses foreign contact, thread, branch and attachment', async () => {
  const { tx, actor, ctx, request } = await setup();
  await tx.create('client_contacts', { active: true, client_id: 'other-client', kind: 'phone' }, { id: '302' });
  await assert.rejects(integrationHandlers['WF-18'](tx, actor, { ...request, contactId: '302' }, ctx), { code: 'CONTACT_SCOPE_MISMATCH' });
  await assert.rejects(integrationHandlers['WF-18'](tx, actor, { ...request, branchId: '99' }, ctx), { code: 'INTEGRATION_BRANCH_FORBIDDEN' });
  await assert.rejects(integrationHandlers['WF-18'](tx, actor, { ...request, attachmentIds: ['foreign-file'] }, ctx), { code: 'ATTACHMENT_FORBIDDEN' });
  await tx.update('communication_threads', '200', { client_id: 'other-client' });
  await assert.rejects(integrationHandlers['WF-18'](tx, actor, request, ctx), { code: 'THREAD_SCOPE_MISMATCH' });
});

test('templates substitute only declared variables', () => {
  const template = { active: true, text: 'Здравствуйте, {{ name }}', allowed_variables_json: ['name'] };
  assert.equal(renderMessageTemplate(template, { name: 'Анна' }), 'Здравствуйте, Анна');
  assert.throws(() => renderMessageTemplate(template, { token: 'never' }), { code: 'INVALID_TEMPLATE_VARIABLE' });
  assert.throws(() => renderMessageTemplate(template, {}), { code: 'MISSING_TEMPLATE_VARIABLE' });
});

test('WF18 outgoing call stays in outbox until a real provider ID arrives', async () => {
  const { tx, actor, ctx, request } = await setup('sipout');
  const result = await integrationHandlers['WF-18'](tx, actor, { ...request, mode: 'call' }, ctx);
  assert.equal(result.callId, null);
  assert.equal((await tx.list('calls')).length, 0);
  assert.equal((await tx.get('integration_events', result.eventId)).event_kind, 'call.start');
});

test('WF18 validates optional lead scope and carries it only in the call envelope', async () => {
  const { tx, actor, ctx, request } = await setup('sipout');
  await tx.create('leads', { client_id: '300', branch_id: '20', stage_id: 'new', source_id: 'source' }, { id: '500' });
  const result = await integrationHandlers['WF-18'](tx, actor, { ...request, mode: 'call', leadId: '500' }, ctx);
  assert.equal((await tx.get('integration_events', result.eventId)).payload_json.payload.lead_id, '500');
  await tx.create('leads', { client_id: 'other-client', branch_id: '20', stage_id: 'new', source_id: 'source' }, { id: '501' });
  await assert.rejects(() => integrationHandlers['WF-18'](tx, actor, { ...request, mode: 'call', leadId: '501' }, ctx), { code: 'LEAD_CLIENT_MISMATCH' });
});

test('WF17 refuses raw or unverified incoming events', async () => {
  const { tx, actor, ctx } = await setup();
  await assert.rejects(integrationHandlers['WF-17'](tx, actor, { envelope: incoming() }, ctx), { code: 'UNVERIFIED_INTEGRATION_EVENT' });
  const event = await legacyInbound(tx, incoming());
  await tx.update('integration_events', event.recordID, { result_json: {} });
  await assert.rejects(integrationHandlers['WF-17'](tx, actor, { eventId: event.recordID }, ctx), { code: 'UNVERIFIED_INTEGRATION_EVENT' });
});

test('WF17 maps confirmed delivery and an older sent event cannot downgrade it', async () => {
  const { tx, actor, ctx, request } = await setup();
  const sent = await integrationHandlers['WF-18'](tx, actor, request, ctx);
  await tx.update('integration_events', sent.eventId, { result_json: { receipt: { status: 'accepted', provider_reference: 'message-1' } } });
  const delivered = await legacyInbound(tx, incoming());
  const result = await integrationHandlers['WF-17'](tx, actor, { eventId: delivered.recordID }, ctx);
  assert.equal(result.message.state, 'delivered');
  assert.equal(result.message.delivered_at, incoming().occurred_at);
  const older = await legacyInbound(tx, incoming({ event_id: 'old-event', occurred_at: '2026-09-10T23:59:00Z', payload: { provider_message_id: 'message-1', state: 'sent' } }));
  const second = await integrationHandlers['WF-17'](tx, actor, { eventId: older.recordID }, ctx);
  assert.equal(second.message.state, 'delivered');
  assert.equal((await integrationHandlers['WF-17'](tx, actor, { eventId: older.recordID }, ctx)).duplicate, true);
});

test('known incoming contact creates a thread with actual external ID and one message', async () => {
  const { tx, actor, ctx } = await setup();
  const envelope = incoming({ kind: 'message.received', payload: { provider_message_id: 'incoming-1', external_thread_id: 'provider-thread-2', channel_code: 'telegram', sender: '+79990000000', text: 'Здравствуйте' } });
  const event = await legacyInbound(tx, envelope);
  const result = await integrationHandlers['WF-17'](tx, actor, { eventId: event.recordID }, ctx);
  assert.equal(result.message.client_id, '300');
  const thread = await tx.get('communication_threads', result.message.thread_id);
  assert.equal(thread.external_thread_id, 'provider-thread-2');
  const repeated = await legacyInbound(tx, { ...envelope, event_id: 'provider-redelivery-new-wrapper' });
  assert.equal((await integrationHandlers['WF-17'](tx, actor, { eventId: repeated.recordID }, ctx)).duplicate, true);
  assert.equal((await tx.list('messages')).length, 1);
});

test('unknown incoming phone creates one lead in the configured initial stage and links its conversation',async()=>{
 const {tx,actor,ctx}=await setup();
 const connection=await tx.get('integration_connections','100');
 await tx.update('integration_connections','100',{settings_json:{...connection.settings_json,business_defaults:{message_branch_id:'20',message_source_id:'500'}}});
 await tx.create('branches',{active:true},{id:'20'});await tx.create('channels',{active:true},{id:'500'});
 await tx.create('lifecycle_states',{entity_kind:'lead',name:'Входящие WhatsApp',code:'custom_inbox',active:true,is_initial:true,is_terminal:false},{id:'501'});
 const payload={provider_message_id:'new-contact-1',external_thread_id:'new-contact-thread',channel_code:'telegram',sender:'+79991239999',text:'Хочу записаться'};
 const event=await legacyInbound(tx,incoming({event_id:'new-contact-event',kind:'message.received',payload}));
 const first=await integrationHandlers['WF-17'](tx,actor,{eventId:event.recordID},ctx);
 assert.ok(first.message);const leads=await tx.list('leads');assert.equal(leads.length,1);assert.equal(leads[0].stage_id,'501');assert.deepEqual(leads[0].communication_thread_ids,[first.message.thread_id]);
 const repeat=await legacyInbound(tx,incoming({event_id:'redelivery-new-contact',kind:'message.received',payload}));
 assert.equal((await integrationHandlers['WF-17'](tx,actor,{eventId:repeat.recordID},ctx)).duplicate,true);
 assert.equal((await tx.list('leads')).length,1);assert.equal((await tx.list('messages')).length,1);
});

test('first outgoing message creates a local conversation and the incoming answer adopts provider identity',async()=>{
 const {tx,actor,ctx,request}=await setup();
 tx.rows.delete('communication_threads/200');
 const first=await integrationHandlers['WF-18'](tx,actor,{...request,threadId:undefined,channelCode:'telegram'},ctx);
 const local=await tx.get('communication_threads',first.message.thread_id);assert.match(local.external_thread_id,/^contact:/);
 const event=await legacyInbound(tx,incoming({event_id:'answer-first-message',kind:'message.received',payload:{provider_message_id:'reply-1',external_thread_id:'real-provider-thread',channel_code:'telegram',sender:'+79990000000',text:'Спасибо'}}));
 const answer=await integrationHandlers['WF-17'](tx,actor,{eventId:event.recordID},ctx);
 assert.equal(answer.message.thread_id,first.message.thread_id);assert.equal((await tx.list('communication_threads')).length,1);
 assert.equal((await tx.get('communication_threads',local.recordID)).external_thread_id,'real-provider-thread');
});

test('message on an existing thread creates a lead after its closed lead and reuses it next time', async () => {
  const { tx, actor, ctx } = await setup();
  await configureIncoming(tx);
  await tx.create('lifecycle_states', { entity_kind: 'lead', name: 'Закрыта', code: 'closed', active: true, is_initial: false, is_terminal: true }, { id: '502' });
  await tx.create('leads', { client_id: '300', branch_id: '20', stage_id: '502', closed_at: '2026-09-10T00:00:00Z', communication_thread_ids: ['200'] }, { id: '503' });
  const first = await processIncoming(tx, actor, ctx, { provider_message_id: 'closed-thread-1', external_thread_id: 'thread-external', channel_code: 'telegram', sender: 'unknown-handle', text: 'Первое сообщение' }, 'closed-thread-event-1');
  assert.ok(first.leadId);
  assert.notEqual(first.leadId, '503');
  assert.equal((await tx.list('leads')).length, 2);
  assert.deepEqual((await tx.get('leads', first.leadId)).communication_thread_ids, ['200']);
  const second = await processIncoming(tx, actor, ctx, { provider_message_id: 'closed-thread-2', external_thread_id: 'thread-external', channel_code: 'telegram', sender: 'another-unknown-handle', text: 'Продолжение' }, 'closed-thread-event-2');
  assert.equal(second.leadId, first.leadId);
  assert.equal((await tx.list('leads')).length, 2);
  assert.equal((await tx.list('messages')).length, 2);
});

test('duplicate incoming message does not rerun lead rules or create another task', async () => {
  const { tx, actor, ctx } = await setup();
  await configureIncoming(tx);
  await tx.create('lifecycle_states', { entity_kind: 'lead', name: 'В работе', code: 'working', active: true, is_initial: false, is_terminal: false }, { id: '502' });
  await tx.create('lifecycle_transitions', { entity_kind: 'lead_message', from_state_id: '501', to_state_id: '502', action_code: 'incoming_message', allowed_role_ids_json: [], conditions_json: [], effect_codes_json: [{ code: 'create_task', title: 'Связаться с клиентом', dueInMinutes: 30, assignment: 'unassigned' }], active: true }, { id: '503' });
  await tx.create('leads', { client_id: '300', branch_id: '20', stage_id: '501' }, { id: '504' });
  const payload = { provider_message_id: 'task-message-1', external_thread_id: 'thread-external', channel_code: 'telegram', sender: '+79990000000', text: 'Нужна запись' };
  const first = await processIncoming(tx, actor, ctx, payload, 'task-message-event-1');
  assert.equal(first.leadId, '504');
  assert.equal((await tx.list('sales_tasks')).length, 1);
  const duplicate = await processIncoming(tx, actor, ctx, payload, 'task-message-event-2');
  assert.equal(duplicate.duplicate, true);
  assert.equal((await tx.list('leads')).length, 1);
  assert.equal((await tx.list('sales_tasks')).length, 1);
});

test('multiple open leads on a thread are saved for manual review without arbitrary linking', async () => {
  const { tx, actor, ctx } = await setup();
  await tx.create('lifecycle_states', { entity_kind: 'lead', name: 'Открыта', code: 'open', active: true, is_initial: false, is_terminal: false }, { id: '501' });
  await tx.create('leads', { client_id: '300', branch_id: '20', stage_id: '501' }, { id: '502' });
  await tx.create('leads', { client_id: '300', branch_id: '20', stage_id: '501' }, { id: '503' });
  const result = await processIncoming(tx, actor, ctx, { provider_message_id: 'ambiguous-1', external_thread_id: 'thread-external', channel_code: 'telegram', sender: '+79990000000', text: 'Не выбирайте заявку' }, 'ambiguous-event');
  assert.equal(result.requiresAttention, true);
  assert.equal(result.routingState, 'manual_review');
  assert.equal(result.code, 'AMBIGUOUS_OPEN_LEADS');
  assert.equal(result.leadId, undefined);
  assert.equal((await tx.list('messages')).length, 1);
  assert.equal((await tx.get('leads', '502')).communication_thread_ids, undefined);
  assert.equal((await tx.get('leads', '503')).communication_thread_ids, undefined);
});

test('open lead in an inaccessible branch is not selected or duplicated', async () => {
  const { tx, actor, ctx } = await setup();
  const scopedActor = { ...actor, superuser: false, access: { allBranches: false }, branches: ['20'] };
  await tx.create('lifecycle_states', { entity_kind: 'lead', name: 'Чужой филиал', code: 'foreign_open', active: true, is_initial: false, is_terminal: false }, { id: '501' });
  await tx.create('leads', { client_id: '300', branch_id: '99', stage_id: '501' }, { id: '502' });
  const result = await processIncoming(tx, scopedActor, ctx, { provider_message_id: 'foreign-branch-1', external_thread_id: 'thread-external', channel_code: 'telegram', sender: '+79990000000', text: 'Филиал недоступен' }, 'foreign-branch-event');
  assert.equal(result.requiresAttention, true);
  assert.equal(result.routingState, 'manual_review');
  assert.equal(result.code, 'LEAD_BRANCH_FORBIDDEN');
  assert.equal(result.leadId, undefined);
  assert.equal((await tx.list('leads')).length, 1);
  assert.equal((await tx.list('messages')).length, 1);
});

test('connection branch scope prevents selecting a foreign lead even for an all-branches actor', async () => {
  const { tx, actor, ctx } = await setup();
  await tx.create('branches', { active: true }, { id: '99' });
  await tx.create('lifecycle_states', { entity_kind: 'lead', name: 'Другой филиал', code: 'connection_foreign_open', active: true, is_initial: false, is_terminal: false }, { id: '501' });
  await tx.create('leads', { client_id: '300', branch_id: '99', stage_id: '501' }, { id: '502' });
  const result = await processIncoming(tx, actor, ctx, { provider_message_id: 'connection-foreign-1', external_thread_id: 'thread-external', channel_code: 'telegram', sender: '+79990000000', text: 'Филиал подключения недоступен' }, 'connection-foreign-event');
  assert.equal(result.requiresAttention, true);
  assert.equal(result.routingState, 'manual_review');
  assert.equal(result.code, 'LEAD_BRANCH_FORBIDDEN');
  assert.equal(result.leadId, undefined);
  assert.equal((await tx.list('leads')).length, 1);
  assert.equal((await tx.list('messages')).length, 1);
  assert.equal((await tx.get('leads', '502')).communication_thread_ids, undefined);
});

test('existing thread routes an unknown sender through the thread client', async () => {
  const { tx, actor, ctx } = await setup();
  await tx.create('lifecycle_states', { entity_kind: 'lead', name: 'Диалог', code: 'dialog', active: true, is_initial: false, is_terminal: false }, { id: '501' });
  await tx.create('leads', { client_id: '300', branch_id: '20', stage_id: '501' }, { id: '502' });
  const result = await processIncoming(tx, actor, ctx, { provider_message_id: 'thread-unknown-sender-1', external_thread_id: 'thread-external', channel_code: 'telegram', sender: '+79991234567', text: 'Отправитель не найден' }, 'thread-unknown-sender-event');
  assert.equal(result.leadId, '502');
  assert.equal(result.message.client_id, '300');
  assert.deepEqual((await tx.get('leads', '502')).communication_thread_ids, ['200']);
  assert.equal((await tx.list('client_contacts', { where: { normalized_value: '+79991234567' } })).length, 0);
});

test('missing defaults preserves known-client message for configuration', async () => {
  const { tx, actor, ctx } = await setup();
  const result = await processIncoming(tx, actor, ctx, { provider_message_id: 'needs-config-1', external_thread_id: 'thread-external', channel_code: 'telegram', sender: 'unknown-handle', text: 'Нужна настройка' }, 'needs-config-event');
  assert.equal(result.routingState, 'needs_configuration');
  assert.equal(result.requiresAttention, true);
  assert.equal((await tx.list('messages')).length, 1);
  assert.equal((await tx.list('leads')).length, 0);
});

test('automation failure keeps the message and returns its error code', async () => {
  const { tx, actor, ctx } = await setup();
  await configureIncoming(tx);
  await tx.create('lifecycle_states', { entity_kind: 'lead', name: 'Отключённая цель', code: 'disabled_target', active: false, is_initial: false, is_terminal: false }, { id: '502' });
  await tx.create('lifecycle_transitions', { entity_kind: 'lead_message', from_state_id: '501', to_state_id: '502', action_code: 'incoming_message', allowed_role_ids_json: [], conditions_json: [], effect_codes_json: [], active: true }, { id: '503' });
  await tx.create('leads', { client_id: '300', branch_id: '20', stage_id: '501' }, { id: '504' });
  const result = await processIncoming(tx, actor, ctx, { provider_message_id: 'automation-failure-1', external_thread_id: 'thread-external', channel_code: 'telegram', sender: '+79990000000', text: 'Не терять сообщение' }, 'automation-failure-event');
  assert.equal(result.requiresAttention, true);
  assert.equal(result.routingState, 'automation_failed');
  assert.equal(result.code, 'INVALID_INCOMING_STAGE');
  assert.equal((await tx.list('messages')).length, 1);
});

test('partial lead creation rolls back its lead and touchpoint while preserving the incoming message', async () => {
  const { tx, actor, ctx } = await setup();
  await configureIncoming(tx);
  const create = tx.create.bind(tx);
  let injected = false;
  tx.create = async (module, data, options = {}) => {
    const row = await create(module, data, options);
    if (!injected && module === 'touchpoints' && data.lead_id) {
      injected = true;
      throw Object.assign(new Error('simulated partial lead failure'), { code: 'PARTIAL_LEAD_CREATE' });
    }
    return row;
  };
  const result = await processIncoming(tx, actor, ctx, { provider_message_id: 'partial-lead-1', external_thread_id: 'thread-external', channel_code: 'telegram', sender: 'unknown-handle', text: 'Сообщение не терять' }, 'partial-lead-event');
  assert.equal(result.requiresAttention, true);
  assert.equal(result.routingState, 'manual_review');
  assert.equal(result.code, 'PARTIAL_LEAD_CREATE');
  assert.equal((await tx.list('messages')).length, 1);
  assert.equal((await tx.list('leads')).length, 0);
  assert.equal((await tx.list('touchpoints')).length, 0);
});

test('WF17 saves retry after rolling back partial business effects, then succeeds once', async () => {
  const { tx, actor, ctx } = await setup();
  const event = await legacyInbound(tx, incoming({ kind: 'message.received', payload: { provider_message_id: 'retry-message', external_thread_id: 'retry-thread', channel_code: 'telegram', sender: '+79990000000', text: 'Тест повтора' } }));
  const create = tx.create.bind(tx);
  tx.create = async (module, ...args) => {
    const row = await create(module, ...args);
    if (module === 'messages') throw new Error('database failure token=must-not-be-saved');
    return row;
  };
  const first = await integrationHandlers['WF-17'](tx, actor, { eventId: event.recordID }, ctx);
  assert.equal(first.processed, false);
  assert.equal(first.state, 'retry');
  assert.equal(first.errorCode, 'INTERNAL_PROCESSING_ERROR');
  assert.equal((await tx.get('integration_events', event.recordID)).attempts, 1);
  assert.equal((await tx.list('messages')).length, 0);
  assert.equal((await tx.list('communication_threads', { where: { external_thread_id: 'retry-thread' } })).length, 0);
  assert.equal(JSON.stringify(await tx.get('integration_events', event.recordID)).includes('must-not-be-saved'), false);
  assert.ok(Date.parse(first.nextAttemptAt) > Date.now());
  await assert.rejects(integrationHandlers['WF-17'](tx, actor, { eventId: event.recordID }, ctx), { code: 'INTEGRATION_EVENT_NOT_DUE' });
  tx.create = create;
  await tx.update('integration_events', event.recordID, { next_attempt_at: new Date(Date.now() - 1000).toISOString() });
  const second = await integrationHandlers['WF-17'](tx, actor, { eventId: event.recordID }, ctx);
  assert.equal(second.message.provider_message_id, 'retry-message');
  assert.equal((await tx.get('integration_events', event.recordID)).state, 'done');
  assert.equal((await tx.get('integration_events', event.recordID)).attempts, 2);
  assert.equal((await tx.list('messages')).length, 1);
});

test('WF17 bounds unresolved-source retries and stores terminal failure', async () => {
  const { tx, actor, ctx } = await setup();
  const event = await legacyInbound(tx, incoming());
  await tx.update('integration_events', event.recordID, { result_json: { queue: { authenticated: true, max_attempts: 2 } } });
  const first = await integrationHandlers['WF-17'](tx, actor, { eventId: event.recordID }, ctx);
  assert.equal(first.state, 'retry');
  assert.equal(first.errorCode, 'INTEGRATION_OPERATION_UNRESOLVED');
  await tx.update('integration_events', event.recordID, { next_attempt_at: new Date(Date.now() - 1000).toISOString() });
  const last = await integrationHandlers['WF-17'](tx, actor, { eventId: event.recordID }, ctx);
  assert.equal(last.state, 'failed');
  assert.equal(last.requiresAttention, true);
  const stored = await tx.get('integration_events', event.recordID);
  assert.equal(stored.attempts, 2);
  assert.equal(stored.next_attempt_at, null);
  assert.equal(stored.error_code, 'INTEGRATION_OPERATION_UNRESOLVED');
});

test('WF20 hidden number stays unlinked and phases never create a second call', async () => {
  const { tx, actor, ctx } = await setup('sipout');
  const configured = await tx.get('integration_connections', '100');
  await tx.update('integration_connections', '100', { settings_json: { ...configured.settings_json, business_defaults: { ...configured.settings_json.business_defaults, call_branch_id: '20' } } });
  const payload = { external_call_id: 'call-1', direction: 'in', started_at: '2026-09-11T00:00:00Z', state: 'completed', duration_seconds: 40 };
  const completed = await legacyInbound(tx, incoming({ kind: 'call.updated', payload }));
  const result = await integrationHandlers['WF-20'](tx, actor, { eventId: completed.recordID }, ctx);
  assert.equal(result.requiresAttention, true);
  assert.equal(result.call.client_id, undefined);
  const old = await legacyInbound(tx, incoming({ kind: 'call.updated', event_id: 'older-phase', payload: { ...payload, state: 'ringing', duration_seconds: 0 } }));
  const repeated = await integrationHandlers['WF-20'](tx, actor, { eventId: old.recordID }, ctx);
  assert.equal(repeated.call.recordID, result.call.recordID);
  assert.equal(repeated.call.provider_result, 'completed');
  assert.equal(repeated.call.duration_seconds, 40);
  assert.equal((await tx.list('calls')).length, 1);
});

test('WF19 returns a queued payment intent, actual URL comes only from receipt', async () => {
  const { tx, actor, ctx } = await setup('yookassa');
  await tx.create('sales', { client_id: '300', branch_id: '20', state: 'posted', total_minor: '5000' }, { id: '800' });
  const result = await integrationHandlers['WF-19'](tx, actor, { connectionId: '100', branchId: '20', clientId: '300', saleId: '800', purpose: 'existing_product', amountMinor: '3000', currency: 'RUB' }, ctx);
  assert.equal(result.confirmationUrl, null);
  assert.equal(result.intent.state, 'created');
  const event = await tx.get('integration_events', result.eventId);
  await applyProviderReceipt(tx, { status: 'pending', provider_reference: 'payment-1', confirmation_url: 'https://pay.test.invalid/1', expires_at: '2026-09-11T12:00:00Z' }, event);
  const intent = await tx.get('payment_intents', result.intent.recordID);
  assert.equal(intent.state, 'pending');
  assert.equal(intent.confirmation_url, 'https://pay.test.invalid/1');
  assert.equal(intent.money_movement_id, undefined);
});

test('WF17 payment mismatch cannot post a payment or mark intent paid', async () => {
  const { tx, actor, ctx } = await setup('yookassa');
  const intent = await tx.create('payment_intents', { client_id: '300', connection_id: '100', amount_minor: '3000', currency: 'RUB', state: 'pending', operation_id: '700' });
  await tx.create('integration_events', { connection_id: '100', direction: 'out', event_kind: 'payment.create', payload_json: { payload: { payment_intent_id: intent.recordID } }, result_json: { receipt: { provider_reference: 'payment-1' } } });
  const event = await legacyInbound(tx, incoming({ kind: 'payment.status', payload: { provider_payment_id: 'payment-1', state: 'succeeded', amount_minor: 2000, currency: 'RUB', external_account_id: 'test-account' } }));
  const failed = await integrationHandlers['WF-17'](tx, actor, { eventId: event.recordID }, ctx);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.errorCode, 'PAYMENT_VERIFICATION_MISMATCH');
  assert.equal((await tx.get('integration_events', event.recordID)).attempts, 1);
  assert.equal((await tx.get('payment_intents', intent.recordID)).state, 'pending');
  assert.equal((await tx.list('money_movements')).length, 0);
});

test('verified payment uses root WF09 logic, allocates money and marks intent paid once', async () => {
  const { tx, actor, ctx } = await setup('yookassa');
  await tx.create('branches', { active: true, timezone: 'Europe/Moscow' }, { id: '20' });
  const connection = await tx.get('integration_connections', '100');
  await tx.update('integration_connections', '100', { settings_json: { ...connection.settings_json, business_defaults: { cash_account_id: '50', income_category_id: '60' } } });
  await tx.create('cash_accounts', { active: true, currency: 'RUB', branch_id: '20' }, { id: '50' });
  await tx.create('finance_categories', { active: true, kind: 'income' }, { id: '60' });
  await tx.create('sales_policies', { publication_state: 'published', effective_from: '2020-01-01T00:00:00Z', allocation_order_json: ['due_at', 'recordID'], repayment_branch_mode: 'any_branch' }, { id: '80' });
  await tx.create('sales', { client_id: '300', branch_id: '20', state: 'posted', total_minor: '5000' }, { id: '800' });
  await tx.create('sale_items', { sale_id: '800' }, { id: '801' });
  await tx.create('receivables', { client_id: '300', sale_item_id: '801', origin_branch_id: '20', amount_minor: '5000', outstanding_minor: '5000', allocated_minor: '0', cancelled_minor: '0', due_at: '2030-01-01T00:00:00Z' }, { id: '802' });
  const intent = await tx.create('payment_intents', { client_id: '300', sale_id: '800', connection_id: '100', amount_minor: '3000', currency: 'RUB', state: 'pending', operation_id: '700' });
  await tx.create('integration_events', { connection_id: '100', direction: 'out', event_kind: 'payment.create', payload_json: { payload: { payment_intent_id: intent.recordID } }, result_json: { receipt: { provider_reference: 'payment-1' } } });
  const payload = { provider_payment_id: 'payment-1', state: 'succeeded', amount_minor: 3000, currency: 'RUB', external_account_id: 'test-account' };
  const occurred_at = new Date(Date.now() - 1000).toISOString();
  const event = await legacyInbound(tx, incoming({ kind: 'payment.status', occurred_at, payload }));
  const result = await integrationHandlers['WF-17'](tx, actor, { eventId: event.recordID }, ctx);
  assert.ok(result.intent, JSON.stringify(result));
  assert.equal(result.intent.state, 'paid');
  assert.equal(result.payment.movement.amount_minor, '3000');
  assert.equal((await tx.get('receivables', '802')).outstanding_minor, '2000');
  const again = await legacyInbound(tx, incoming({ kind: 'payment.status', event_id: 'payment-wrapper-2', occurred_at, payload }));
  assert.equal((await integrationHandlers['WF-17'](tx, actor, { eventId: again.recordID }, ctx)).duplicate, true);
  assert.equal((await tx.list('money_movements')).length, 1);
});

test('refund callback only acknowledges an exact approved local refund without changing ledger', async () => {
  const { tx, actor, ctx } = await setup('yookassa');
  await tx.create('money_movements', { kind: 'receipt', state: 'posted', client_id: '300', sale_id: '800', provider_connection_id: '100', provider_payment_id: 'payment-1', amount_minor: '5000', cash_branch_id: '20' }, { id: '810' });
  await tx.create('money_movements', { kind: 'refund', state: 'posted', client_id: '300', sale_id: '800', amount_minor: '2000', cash_branch_id: '20' }, { id: '811' });
  await tx.create('refunds', { client_id: '300', sale_id: '800', branch_id: '20', state: 'posted', approved_by: '11', approved_at: '2026-09-11T00:00:00Z', money_movement_id: '811', refund_minor: '2000', operation_id: '700' }, { id: '812' });
  const before = await tx.list('money_movements');
  const payload = { refund_id: '812', provider_refund_id: 'refund-1', provider_payment_id: 'payment-1', state: 'succeeded', amount_minor: 2000, currency: 'RUB', external_account_id: 'test-account' };
  const event = await legacyInbound(tx, incoming({ kind: 'refund.status', payload }));
  const result = await integrationHandlers['WF-17'](tx, actor, { eventId: event.recordID }, ctx);
  assert.equal(result.acknowledged, true);
  assert.equal(result.ledgerChanged, false);
  assert.deepEqual(await tx.list('money_movements'), before);
  assert.equal((await tx.list('external_ids'))[0].target_record_id, '812');
  const again = await legacyInbound(tx, incoming({ kind: 'refund.status', event_id: 'refund-wrapper-2', payload }));
  assert.equal((await integrationHandlers['WF-17'](tx, actor, { eventId: again.recordID }, ctx)).duplicate, true);
  const wrong = await legacyInbound(tx, incoming({ kind: 'refund.status', event_id: 'refund-wrong', payload: { ...payload, amount_minor: 3000 } }));
  assert.equal((await integrationHandlers['WF-17'](tx, actor, { eventId: wrong.recordID }, ctx)).errorCode, 'REFUND_VERIFICATION_MISMATCH');
  await tx.update('refunds', '812', { approved_by: null });
  const unapproved = await legacyInbound(tx, incoming({ kind: 'refund.status', event_id: 'refund-unapproved', payload }));
  assert.equal((await integrationHandlers['WF-17'](tx, actor, { eventId: unapproved.recordID }, ctx)).errorCode, 'REFUND_NOT_APPROVED');
  assert.deepEqual(await tx.list('money_movements'), before);
});

test('late payment on cancelled intent goes to reconciliation without restoring any slot', async () => {
  const { tx, actor, ctx } = await setup('yookassa');
  const intent = await tx.create('payment_intents', { client_id: '300', connection_id: '100', amount_minor: '3000', currency: 'RUB', state: 'cancelled', operation_id: '700' });
  await tx.create('integration_events', { connection_id: '100', direction: 'out', event_kind: 'payment.create', payload_json: { payload: { payment_intent_id: intent.recordID } }, result_json: { receipt: { provider_reference: 'payment-1' } } });
  const event = await legacyInbound(tx, incoming({ kind: 'payment.status', payload: { provider_payment_id: 'payment-1', state: 'succeeded', amount_minor: 3000, currency: 'RUB', external_account_id: 'test-account' } }));
  const result = await integrationHandlers['WF-17'](tx, actor, { eventId: event.recordID }, ctx);
  assert.equal(result.requiresAttention, true);
  assert.equal(result.intent.state, 'unknown');
  assert.equal((await tx.list('reservations')).length, 0);
  assert.equal((await tx.list('money_movements')).length, 0);
});

test('WF21 refuses missing recording and queues a real recording reference without fake analysis ID', async () => {
  const { tx, actor, ctx } = await setup('2b_calls');
  await tx.create('calls', { connection_id: '100', branch_id: '20', external_call_id: 'call-1' }, { id: '500' });
  await assert.rejects(integrationHandlers['WF-21'](tx, actor, { callId: '500', connectionId: '100' }, ctx), { code: 'CALL_RECORDING_REQUIRED' });
  await tx.update('calls', '500', { recording_file: '600' });
  const result = await integrationHandlers['WF-21'](tx, actor, { callId: '500', connectionId: '100', scriptVersion: 'v1' }, ctx);
  assert.equal(result.analysisId, null);
  assert.equal((await tx.list('call_analyses')).length, 0);
  assert.equal((await tx.get('integration_events', result.eventId)).payload_json.payload.recording_file_id, '600');
});

test('WF21 associates analysis with the originating call, never changes a visit', async () => {
  const { tx, actor, ctx } = await setup('2b_calls');
  await tx.create('calls', { connection_id: '100', branch_id: '20', external_call_id: 'call-1', recording_file: '600' }, { id: '500' });
  const submitted = await integrationHandlers['WF-21'](tx, actor, { callId: '500', connectionId: '100' }, ctx);
  await tx.update('integration_events', submitted.eventId, { result_json: { receipt: { provider_reference: 'analysis-1' } } });
  const event = await legacyInbound(tx, incoming({ kind: 'analysis.completed', payload: { external_analysis_id: 'analysis-1', call_id: '500', state: 'succeeded', script_version: 'v1', summary: 'Тестовый разбор', transcript: [{ speaker: 'client', text: 'Запишите меня' }], scores: [{ criterion: 'greeting', score: 1 }] } }));
  const result = await integrationHandlers['WF-21'](tx, actor, { eventId: event.recordID }, ctx);
  assert.equal(result.analysis.call_id, '500');
  assert.equal(result.analysis.state, 'succeeded');
  assert.equal((await tx.list('visits')).length, 0);
});


const ordinaryChannel = '8a587536-f1bd-4203-acb0-e898513233c2';
const telegramBotChannel = 'a44c376b-a2e6-46c1-9a1b-66a4181aa33f';
async function setupWazzupDialogs(fetchImpl = async () => ({ status: 201, json: async () => ({ messageId: 'f66c53a6-957a-46b2-b41b-5a2ef4844bcb' }) })) {
  const fixture = await setup();
  const { tx, ctx } = fixture;
  const { env } = configuredConnection();
  const connection = await tx.get('integration_connections', '100');
  Object.assign(connection.settings_json, { external_api_base_url: 'https://api.wazzup24.com', endpoints: { 'message.send': '/v3/message' }, webhook_verification_mode: 'bearer', external_channel_id: ordinaryChannel, external_channel_ids: [ordinaryChannel, telegramBotChannel] });
  await tx.update('integration_connections', '100', { settings_json: connection.settings_json });
  const adapters = createRuntimeAdapterRegistry({ env, fetchImpl });
  ctx.integrationAdapters = adapters;
  ctx.queue = createIntegrationQueue({ store: { transaction: fn => tx.transaction(fn) }, adapters, newId: queueTx => queueTx.nextId() });
  await configureIncoming(tx);
  const receive = async (id, channel, chatId, contact) => {
    const current = await tx.get('integration_connections', '100');
    const [envelope] = await adapters.get('wazzup').verifyWebhook(current, { headers: { authorization: `Bearer ${env.EPILANIYA_WAZZUP_WEBHOOK_SECRET}` }, rawBody: Buffer.from(JSON.stringify({ messages: [{ messageId: id, channelId: channel, chatType: 'telegram', chatId, contact, isEcho: false, type: 'text', text: 'Хочу записаться' }] })) });
    const event = await inbound(tx, envelope);
    return integrationHandlers['WF-17'](tx, fixture.actor, { eventId: event.recordID }, ctx);
  };
  return { ...fixture, adapters, receive };
}

test('Wazzup unknown numeric messenger creates a lead/contact without colliding with a phone or another channel', async () => {
  const { tx, receive } = await setupWazzupDialogs();
  const ordinary = await receive('unknown-ordinary', ordinaryChannel, '79990000000', { name: 'Имя Telegram' });
  const bot = await receive('unknown-bot', telegramBotChannel, '79990000000', {});
  assert.notEqual(ordinary.message.client_id, '300'); // Existing phone +79990000000 belongs to client 300.
  assert.notEqual(ordinary.message.client_id, bot.message.client_id);
  assert.equal((await tx.get('clients', ordinary.message.client_id)).full_name, 'Имя Telegram');
  assert.equal((await tx.get('clients', bot.message.client_id)).full_name, undefined);
  const contacts = await tx.list('client_contacts', { where: { kind: 'messenger' } });
  assert.deepEqual(contacts.map(contact => contact.normalized_value).sort(), [`wazzup:${ordinaryChannel}:79990000000`, `wazzup:${telegramBotChannel}:79990000000`].sort());
  assert.ok(contacts.every(contact => contact.provider_connection_id === '100'));
  assert.equal((await tx.list('leads')).length, 2);
  assert.equal((await receive('unknown-bot', telegramBotChannel, '79990000000', {})).duplicate, true);
  assert.equal((await tx.list('leads')).length, 2);
  assert.equal((await tx.list('messages')).length, 2);
});

test('Wazzup workflow reply carries the persisted thread and cannot be retargeted with another contact', async () => {
  const calls = [];
  const { tx, actor, ctx, request, adapters, receive } = await setupWazzupDialogs(async (_url, options) => { calls.push(JSON.parse(options.body)); return { status: 201, json: async () => ({ messageId: 'f66c53a6-957a-46b2-b41b-5a2ef4844bcb' }) }; });
  const received = await receive('known-bot', telegramBotChannel, '42', { phone: '79990000000' });
  await tx.create('client_contacts', { client_id: '300', kind: 'phone', normalized_value: '+79991112233', active: true }, { id: '302' });
  const sent = await integrationHandlers['WF-18'](tx, actor, { ...request, contactId: '302', threadId: received.message.thread_id }, ctx);
  const event = await tx.get('integration_events', sent.eventId);
  assert.equal(event.payload_json.payload.external_thread_id, `${telegramBotChannel}:42`);
  const connection = await tx.get('integration_connections', '100');
  await adapters.get('wazzup').execute(connection, event.payload_json, { operationKey: ctx.key });
  assert.equal(calls[0].channelId, telegramBotChannel);
  assert.equal(calls[0].chatId, '42');
  assert.equal(calls[0].phone, undefined);
  await tx.create('client_contacts', { client_id: 'other-client', kind: 'phone', normalized_value: '+79991112233', active: true }, { id: '303' });
  await assert.rejects(integrationHandlers['WF-18'](tx, actor, { ...request, contactId: '303', threadId: received.message.thread_id }, ctx), { code: 'CONTACT_SCOPE_MISMATCH' });
});

test('Wazzup pending phone thread is adopted only by its contact on the default channel', async () => {
  const { tx, actor, ctx, request, receive } = await setupWazzupDialogs();
  tx.rows.delete('communication_threads/200');
  const sent = await integrationHandlers['WF-18'](tx, actor, { ...request, threadId: undefined, channelCode: 'telegram' }, ctx);
  const pendingId = sent.message.thread_id;
  const pendingExternalId = (await tx.get('communication_threads', pendingId)).external_thread_id;
  const bot = await receive('pending-bot', telegramBotChannel, '42', { phone: '79990000000' });
  assert.notEqual(bot.message.thread_id, pendingId);
  assert.equal((await tx.get('communication_threads', pendingId)).external_thread_id, pendingExternalId);
  await tx.create('client_contacts', { client_id: '300', kind: 'phone', normalized_value: '+79991112233', active: true }, { id: '302' });
  await assert.rejects(integrationHandlers['WF-18'](tx, actor, { ...request, contactId: '302', threadId: pendingId }, { ...ctx, key: 'wrong-pending-contact' }), { code: 'CONTACT_THREAD_MISMATCH' });
  const other = await receive('pending-other-phone', ordinaryChannel, '43', { phone: '79991112233' });
  assert.notEqual(other.message.thread_id, pendingId);
  const exact = await receive('pending-exact', ordinaryChannel, '44', { phone: '79990000000' });
  assert.equal(exact.message.thread_id, pendingId);
  assert.equal((await tx.get('communication_threads', pendingId)).external_thread_id, `${ordinaryChannel}:44`);
});

test('Wazzup does not initiate a pending dialogue with a messenger identity', async () => {
  const { tx, actor, ctx, request } = await setupWazzupDialogs();
  tx.rows.delete('communication_threads/200');
  await tx.create('client_contacts', { client_id: '300', kind: 'messenger', normalized_value: `wazzup:${telegramBotChannel}:42`, provider_connection_id: '100', active: true }, { id: '302' });
  await assert.rejects(integrationHandlers['WF-18'](tx, actor, { ...request, contactId: '302', threadId: undefined, channelCode: 'telegram' }, ctx), { code: 'PHONE_CONTACT_REQUIRED' });
  assert.equal((await tx.list('communication_threads')).length, 0);
});


test('Wazzup queued inbound cannot mutate a client after its source channel is revoked', async () => {
  const { tx, actor, ctx } = await setupWazzupDialogs();
  const connection = await tx.get('integration_connections', '100');
  await tx.update('integration_connections', '100', { settings_json: { ...connection.settings_json, external_channel_ids: [ordinaryChannel] } });
  const event = await inbound(tx, incoming({ event_id: 'revoked-channel', kind: 'message.received', payload: {
    provider_message_id: 'revoked-message', external_thread_id: `${telegramBotChannel}:42`, channel_code: 'telegram',
    sender_kind: 'messenger', sender: `wazzup:${telegramBotChannel}:42`, text: 'Do not apply',
  } }));
  const result = await integrationHandlers['WF-17'](tx, actor, { eventId: event.recordID }, ctx);
  assert.equal(result.errorCode, 'INTEGRATION_CHANNEL_UNAVAILABLE');
  assert.equal((await tx.list('clients')).length, 1);
  assert.equal((await tx.list('messages')).length, 0);
  assert.equal((await tx.list('leads')).length, 0);
});


test('Wazzup legacy inbox without sender_kind fails closed before phone matching', async () => {
  const { tx, actor, ctx } = await setupWazzupDialogs();
  const event = await inbound(tx, incoming({ event_id: 'legacy-wazzup-no-kind', kind: 'message.received', payload: {
    provider_message_id: 'legacy-wazzup-message', external_thread_id: `${ordinaryChannel}:79990000000`, channel_code: 'telegram',
    sender: '79990000000', text: 'No phone inference',
  } }));
  const result = await integrationHandlers['WF-17'](tx, actor, { eventId: event.recordID }, ctx);
  assert.equal(result.errorCode, 'WAZZUP_SENDER_KIND_REQUIRED');
  assert.equal(result.state, 'failed');
  assert.equal((await tx.list('messages')).length, 0);
  assert.equal((await tx.list('clients')).length, 1);
  assert.equal((await tx.list('leads')).length, 0);
});

async function setupMissedCall() {
  const setupResult = await setup('sipout');
  const {tx} = setupResult;
  setupResult.ctx.sipoutMissedCallLeadVerified = true;
  const connection = await tx.get('integration_connections', '100');
  await tx.update('integration_connections', '100', {settings_json: {...connection.settings_json, business_defaults: {call_branch_id:'20', call_source_id:'500'}}});
  await tx.create('branches', {active:true}, {id:'20'});
  await tx.create('channels', {active:true}, {id:'500'});
  await tx.create('lifecycle_states', {entity_kind:'lead',pipeline_code:'primary',code:'amo_primary_new',active:true,is_initial:true,is_terminal:false,sort_order:'13'}, {id:'501'});
  await tx.create('lifecycle_states', {entity_kind:'lead',pipeline_code:'primary',code:'amo_primary_assigned',active:true,is_initial:false,is_terminal:false,sort_order:'14'}, {id:'502'});
  return setupResult;
}
async function callPhase(tx, actor, ctx, payload, eventId) {
  const event=await inbound(tx,incoming({kind:'call.updated',event_id:eventId,payload}));
  return integrationHandlers['WF-20'](tx,actor,{eventId:event.recordID},ctx);
}

test('new incoming missed caller creates one linked lead at the initial stage across phases', async () => {
  const {tx,actor,ctx}=await setupMissedCall();
  const p={external_call_id:'call-new',direction:'in',phone_raw:'+79991112233',started_at:'2026-09-11T00:00:00Z',state:'ringing'};
  const ring=await callPhase(tx,actor,ctx,p,'ring');
  assert.equal(ring.call.lead_id,undefined);
  assert.equal((await tx.list('leads')).length,0);
  const {phone_raw: _phone, ...withoutPhone}=p;
  const missed=await callPhase(tx,actor,ctx,{...withoutPhone,state:'missed'},'missed');
  const lead=await tx.get('leads',missed.call.lead_id);
  assert.equal(lead.stage_id,'501');
  assert.equal(lead.client_id,missed.call.client_id);
  assert.equal((await tx.list('touchpoints')).length,1);
  const replay=await callPhase(tx,actor,ctx,{...p,state:'missed'},'missed-again');
  assert.equal(replay.call.lead_id,lead.recordID);
  assert.equal((await tx.list('leads')).length,1);
  assert.equal((await tx.list('calls')).length,1);
  assert.equal((await tx.list('sales_tasks')).length,0);
  assert.equal((await tx.list('scheduled_actions')).length,0);
});

test('a confirmed missed call from a new number can open an unassigned deal for the network', async () => {
  const {tx, actor, ctx} = await setupMissedCall();
  const connection = await tx.get('integration_connections', '100');
  await tx.update('integration_connections', '100', {
    branch_ids: [], settings_json: {...connection.settings_json, business_defaults: {call_source_id: '500'}},
  });
  const payload = {external_call_id: 'network-missed', direction: 'in', phone_raw: '+79991112233',
    started_at: '2026-09-11T00:00:00Z', state: 'missed'};
  const result = await callPhase(tx, actor, ctx, payload, 'network-missed-1');
  const lead = await tx.get('leads', result.call.lead_id);
  assert.equal(result.call.branch_id, undefined);
  assert.equal(lead.branch_id, undefined);
  assert.equal(lead.stage_id, '501');
  assert.equal((await callPhase(tx, actor, ctx, payload, 'network-missed-2')).call.lead_id, lead.recordID);
  assert.equal((await tx.list('leads')).length, 1);
});

test('known, ambiguous, outgoing and unconfirmed callers do not create missed call leads', async () => {
  const {tx,actor,ctx}=await setupMissedCall();
  const p={external_call_id:'known',direction:'in',phone_raw:'+79990000000',started_at:'2026-09-11T00:00:00Z',state:'missed'};
  const known=await callPhase(tx,actor,ctx,p,'known');
  assert.equal(known.call.client_id,'300');
  await tx.create('client_contacts',{client_id:'other',kind:'phone',normalized_value:p.phone_raw,active:true});
  const ambiguous=await callPhase(tx,actor,ctx,{...p,external_call_id:'ambiguous'},'ambiguous');
  assert.equal(ambiguous.requiresAttention,true);
  await callPhase(tx,actor,ctx,{...p,external_call_id:'outgoing',direction:'out',phone_raw:'+79991112233'},'outgoing');
  await tx.create('clients',{active:true},{id:'302'});
  await tx.create('client_contacts',{client_id:'302',kind:'phone',normalized_value:'+79991112244',active:true});
  await callPhase(tx,actor,ctx,{...p,external_call_id:'answered',state:'answered',phone_raw:'+79991112244'},'answered');
  const conflict=await callPhase(tx,actor,ctx,{...p,external_call_id:'answered',state:'missed',phone_raw:'+79991112244'},'late-missed');
  assert.equal(conflict.errorCode,'CALL_MISSED_CONFLICT');
  const again=await callPhase(tx,actor,ctx,{...p,external_call_id:'answered',state:'missed',phone_raw:'+79991112244'},'late-missed-again');
  assert.equal(again.errorCode,'CALL_MISSED_CONFLICT');
  assert.equal((await tx.list('leads')).length,0);
});

test('changed target stage fails closed and rolls back client and lead', async () => {
  const {tx,actor,ctx}=await setupMissedCall();
  await tx.update('lifecycle_states','501',{code:'different'});
  const p={external_call_id:'call-stage',direction:'in',phone_raw:'+79991112233',started_at:'2026-09-11T00:00:00Z',state:'missed'};
  const result=await callPhase(tx,actor,ctx,p,'bad-stage');
  assert.equal(result.errorCode,'MISSED_CALL_STAGE_INVALID');
  assert.equal((await tx.list('leads')).length,0);
  assert.equal((await tx.list('calls')).length,0);
  assert.equal((await tx.list('clients')).length,1);
});


test('unenabled routing preserves legacy SipOut creation for a non-missed new caller', async () => {
  const {tx,actor,ctx}=await setupMissedCall();
  delete ctx.sipoutMissedCallLeadVerified;
  await tx.create('lifecycle_states',{entity_kind:'lead',pipeline_code:'default',code:'default_new',active:true,is_initial:true,is_terminal:false,sort_order:'1'},{id:'503'});
  const p={external_call_id:'legacy',direction:'in',phone_raw:'+79991112233',started_at:'2026-09-11T00:00:00Z',state:'ringing'};
  const result=await callPhase(tx,actor,ctx,p,'legacy-ring');
  assert.equal((await tx.get('leads',result.call.lead_id)).stage_id,'503');
});

test('late phases never overwrite a confirmed missed call outcome', async () => {
  const {tx,actor,ctx}=await setupMissedCall();
  const p={external_call_id:'monotonic',direction:'in',phone_raw:'+79991112233',started_at:'2026-09-11T00:00:00Z',state:'missed'};
  const result=await callPhase(tx,actor,ctx,p,'missed-first');
  const late=await callPhase(tx,actor,ctx,{...p,state:'ringing',duration_seconds:100},'late-ring');
  assert.equal(late.call.provider_result,'missed');
  assert.equal(late.call.duration_seconds,undefined);
  for (const state of ['answered','completed','failed']) {
    const conflict=await callPhase(tx,actor,ctx,{...p,state},`late-${state}`);
    assert.equal(conflict.errorCode,'CALL_MISSED_CONFLICT');
  }
  assert.equal((await tx.get('calls',result.call.recordID)).provider_result,'missed');
  assert.equal((await tx.list('leads')).length,1);
});

async function setupCorrelatedCall() {
  const {tx,actor,ctx,request}=await setup('sipout');
  await tx.create('leads',{client_id:'300',branch_id:'20',stage_id:'new',source_id:'source'},{id:'500'});
  const sent=await integrationHandlers['WF-18'](tx,actor,{...request,mode:'call',leadId:'500'},ctx);
  await tx.update('integration_events',sent.eventId,{state:'done',result_json:{receipt:{status:'accepted',provider_reference:'call-proof',verified_account_id:'test-account'}}});
  const payload={external_call_id:'call-proof',external_account_id:'test-account',direction:'out',phone_raw:'+79990000000',started_at:'2026-09-11T00:00:00Z',state:'completed'};
  async function event(input=payload, verified=true, eventId='call-update') {
    const row=await inbound(tx,incoming({kind:'call.updated',event_id:eventId,payload:input}));
    if(verified)await tx.update('integration_events',row.recordID,{result_json:{queue:{authenticated:true,verified_account_id:'test-account'}}});
    return row;
  }
  return {tx,actor,ctx,sent,payload,event};
}

test('verified outbox call links exact client and lead, including phase replay', async()=>{
  const {tx,actor,ctx,sent,payload,event}=await setupCorrelatedCall();
  assert.equal((await tx.get('integration_events',sent.eventId)).payload_json.payload.external_account_id,'test-account');
  const e=await event();const first=await integrationHandlers['WF-20'](tx,actor,{eventId:e.recordID},ctx);
  assert.equal(first.call.client_id,'300');assert.equal(first.call.lead_id,'500');assert.equal(first.call.branch_id,'20');
  const duplicate=await integrationHandlers['WF-20'](tx,actor,{eventId:e.recordID},ctx);assert.equal(duplicate.duplicate,true);
  const later=await event({...payload,state:'ringing'},true,'later');const replay=await integrationHandlers['WF-20'](tx,actor,{eventId:later.recordID},ctx);
  assert.equal(replay.call.recordID,first.call.recordID);assert.equal(replay.call.lead_id,'500');assert.equal(replay.call.provider_result,'completed');
  assert.equal((await tx.list('calls')).length,1);
});

test('payload account claim alone and legacy outbox are held without guessing a deal', async()=>{
  const {tx,actor,ctx,sent,event}=await setupCorrelatedCall();
  const e=await event(undefined,false);const result=await integrationHandlers['WF-20'](tx,actor,{eventId:e.recordID},ctx);
  assert.equal(result.requiresAttention,true);assert.equal(result.call.business_result,'call_correlation_review');
  assert.equal(result.call.client_id,undefined);assert.equal(result.call.lead_id,undefined);
  const outbox=await tx.get('integration_events',sent.eventId);delete outbox.payload_json.payload.external_account_id;
  await tx.update('integration_events',sent.eventId,{payload_json:outbox.payload_json});
  const later=await event(undefined,true,'legacy');const held=await integrationHandlers['WF-20'](tx,actor,{eventId:later.recordID},ctx);
  assert.equal(held.requiresAttention,true);assert.equal(held.call.recordID,result.call.recordID);assert.equal(held.call.lead_id,undefined);
});

test('outbox correlation rejects changed account, mismatched lead or ambiguous phone',async()=>{
  for(const scenario of ['repoint','incoming_account','lead_client','lead_branch','ambiguous','different_owner','phone']) {
    const {tx,actor,ctx,payload,event}=await setupCorrelatedCall();
    if(scenario==='repoint')await tx.update('integration_connections','100',{external_account_id:'new-account'});
    if(scenario==='lead_client')await tx.update('leads','500',{client_id:'other'});
    if(scenario==='lead_branch')await tx.update('leads','500',{branch_id:'99'});
    if(scenario==='ambiguous')await tx.create('client_contacts',{client_id:'other',kind:'phone',normalized_value:payload.phone_raw,active:true});
    if(scenario==='different_owner')await tx.update('client_contacts','301',{client_id:'other'});
    const changed=scenario==='incoming_account'?{...payload,external_account_id:'other-account'}:scenario==='phone'?{...payload,phone_raw:'+79991112233'}:payload;
    const e=await event(changed);const result=await integrationHandlers['WF-20'](tx,actor,{eventId:e.recordID},ctx);
    const codes={repoint:'CALL_ACCOUNT_MISMATCH',incoming_account:'CALL_ACCOUNT_MISMATCH',lead_client:'CALL_LEAD_CLIENT_MISMATCH',lead_branch:'CALL_LEAD_BRANCH_MISMATCH',ambiguous:'CALL_CONTACT_AMBIGUOUS',different_owner:'CALL_CONTACT_AMBIGUOUS',phone:'CALL_IDENTITY_MISMATCH'};
    assert.equal(result.errorCode,codes[scenario],scenario);assert.equal((await tx.list('calls')).length,0,scenario);
  }
});

test('outbox reference requires a unique confirmed receipt and never guesses from another account',async()=>{
  const {tx,actor,ctx,sent,payload,event}=await setupCorrelatedCall();
  const first=await tx.get('integration_events',sent.eventId);
  await tx.create('integration_events',{...first,recordID:undefined});
  const e=await event();const ambiguous=await integrationHandlers['WF-20'](tx,actor,{eventId:e.recordID},ctx);
  assert.equal(ambiguous.errorCode,'INTEGRATION_OPERATION_UNRESOLVED');
  assert.equal((await tx.list('calls')).length,0);
  const second=await setupCorrelatedCall();
  await second.tx.update('integration_events',second.sent.eventId,{state:'pending'});
  const p={...second.payload,operation_key:'integration-operation-1'};
  const unconfirmed=await second.event(p);const held=await integrationHandlers['WF-20'](second.tx,second.actor,{eventId:unconfirmed.recordID},second.ctx);
  assert.equal(held.requiresAttention,true);assert.equal(held.call.lead_id,undefined);
});


test('wrong verified account and existing conflicting links cannot be overwritten',async()=>{
  const first=await setupCorrelatedCall();
  const bad=await first.event();
  await first.tx.update('integration_events',bad.recordID,{result_json:{queue:{authenticated:true,verified_account_id:'other-account'}}});
  const account=await integrationHandlers['WF-20'](first.tx,first.actor,{eventId:bad.recordID},first.ctx);
  assert.equal(account.errorCode,'CALL_ACCOUNT_MISMATCH');
  assert.equal((await first.tx.list('calls')).length,0);
  for(const [field,value,expected] of [['client_id','other','CALL_CLIENT_MISMATCH'],['lead_id','other','CALL_LEAD_MISMATCH']]) {
    const f=await setupCorrelatedCall();
    await f.tx.create('calls',{connection_id:'100',branch_id:'20',external_call_id:'call-proof',direction:'out',phone_normalized:f.payload.phone_raw,client_id:'300',provider_result:'ringing',[field]:value},{id:'700'});
    const e=await f.event();const result=await integrationHandlers['WF-20'](f.tx,f.actor,{eventId:e.recordID},f.ctx);
    assert.equal(result.errorCode,expected);assert.equal((await f.tx.get('calls','700'))[field],value);
  }
});

test('missing receipt remains review on replay and does not infer a client',async()=>{
  const f=await setupCorrelatedCall();
  await f.tx.update('integration_events',f.sent.eventId,{state:'pending',result_json:{}});
  const payload={...f.payload,operation_key:'integration-operation-1'};
  const firstEvent=await f.event(payload);const first=await integrationHandlers['WF-20'](f.tx,f.actor,{eventId:firstEvent.recordID},f.ctx);
  assert.equal(first.requiresAttention,true);assert.equal(first.call.client_id,undefined);
  const duplicate=await integrationHandlers['WF-20'](f.tx,f.actor,{eventId:firstEvent.recordID},f.ctx);assert.equal(duplicate.duplicate,true);
  const laterEvent=await f.event(payload,true,'retry-without-receipt');const later=await integrationHandlers['WF-20'](f.tx,f.actor,{eventId:laterEvent.recordID},f.ctx);
  assert.equal(later.call.recordID,first.call.recordID);assert.equal(later.call.lead_id,undefined);assert.equal((await f.tx.list('calls')).length,1);
});


test('an outgoing event without proven outbox is stored for review without phone-based association',async()=>{
  const {tx,actor,ctx}=await setup('sipout');
  const connection=await tx.get('integration_connections','100');
  await tx.update('integration_connections','100',{settings_json:{...connection.settings_json,business_defaults:{call_branch_id:'20'}}});
  const payload={external_call_id:'unmatched',direction:'out',phone_raw:'+79990000000',started_at:'2026-09-11T00:00:00Z',state:'completed'};
  const event=await inbound(tx,incoming({kind:'call.updated',event_id:'unmatched',payload}));
  const result=await integrationHandlers['WF-20'](tx,actor,{eventId:event.recordID},ctx);
  assert.equal(result.requiresAttention,true);assert.equal(result.call.business_result,'call_correlation_review');
  assert.equal(result.call.client_id,undefined);assert.equal(result.call.lead_id,undefined);
});


test('trusted correlation cannot overwrite a prior different phone when later phase omits phone',async()=>{
  const f=await setupCorrelatedCall();
  await f.tx.create('calls',{connection_id:'100',branch_id:'20',external_call_id:'call-proof',direction:'out',phone_normalized:'+79991112233',provider_result:'ringing'},{id:'700'});
  const {phone_raw: _phone,...withoutPhone}=f.payload;
  const e=await f.event(withoutPhone);const result=await integrationHandlers['WF-20'](f.tx,f.actor,{eventId:e.recordID},f.ctx);
  assert.equal(result.errorCode,'CALL_IDENTITY_MISMATCH');assert.equal((await f.tx.get('calls','700')).lead_id,undefined);
});


test('receipt without provider-attested account cannot activate outgoing correlation',async()=>{
  const f=await setupCorrelatedCall();
  await f.tx.update('integration_events',f.sent.eventId,{result_json:{receipt:{status:'accepted',provider_reference:'call-proof'}}});
  const e=await f.event();const result=await integrationHandlers['WF-20'](f.tx,f.actor,{eventId:e.recordID},f.ctx);
  assert.equal(result.requiresAttention,true);assert.equal(result.call.lead_id,undefined);
});
