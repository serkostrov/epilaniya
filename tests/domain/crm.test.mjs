import test from 'node:test';
import assert from 'node:assert/strict';
import { CONNECTION_TEMPLATES } from '../../modules/integrations/providers.mjs';
import { leadCreate, leadTransition } from '../../modules/domain/crm/clients.mjs';
import { readCommunicationOptions } from '../../modules/domain/crm/crm-read.mjs';
import { buildReadQuery, parseReadQuery } from '../../modules/domain/read-query.mjs';
import { definitions } from '../../modules/domain/config.mjs';
import { Transaction } from '../../modules/domain/store.mjs';

class FakeTx {
  constructor() { this.networkId = '10'; this.actorId = '11'; this.operationId = '700'; this.sequence = 1000; this.rows = new Map(); this.audits = []; this.locks = []; }
  async lock(key) { this.locks.push(String(key)); }
  async id() { return String(++this.sequence); }
  async get(module, id, options = {}) { const row = this.rows.get(`${module}/${id}`); if (!row && !options.optional) throw Object.assign(new Error(`Missing ${module}/${id}`), { code: 'NOT_FOUND' }); return row ? structuredClone(row) : null; }
  async list(module, { where = {}, limit = 1000 } = {}) { return [...this.rows.values()].filter(row => row.module === module && Object.entries(where).every(([key, value]) => String(row[key]) === String(value))).slice(0, limit).map(row => structuredClone(row)); }
  async create(module, data, options = {}) { const row = { recordID: String(options.id ?? await this.id()), revision: 1, network_id: this.networkId, module, ...structuredClone(data) }; this.rows.set(`${module}/${row.recordID}`, row); return structuredClone(row); }
  async update(module, id, patch, options = {}) { const old = await this.get(module, id); if (options.expectedRevision !== null && options.expectedRevision !== undefined) assert.equal(Number(options.expectedRevision), old.revision); const row = { ...old, ...structuredClone(patch), revision: old.revision + 1 }; this.rows.set(`${module}/${id}`, row); if (options.audit) await this.audit(module, id, 'update', old, row); return structuredClone(row); }
  async audit(module, id, action, before, after, reason) { this.audits.push({ module, id, action, before, after, reason }); }
}

const actor = { allowedActions: ['WF-18'], id: '11', networkId: '10', employeeId: '400', branches: ['20'], roles: ['owner'], roleIds: [], superuser: true };

async function fixture() {
  const tx = new FakeTx();
  await tx.create('channels', { active: true, code: 'site', name: 'Сайт' }, { id: '50' });
  await tx.create('branches', { active: true, name: 'Филиал А', timezone: 'Europe/Volgograd' }, { id: '20' });
  await tx.create('clients', { active: true, full_name: 'Анна' }, { id: '300' });
  await tx.create('employees', { active: true, status: 'active', full_name: 'Оператор' }, { id: '400' });
  await tx.create('employee_branches', { employee_id: '400', branch_id: '20', active: true, valid_from: '2020-01-01' }, { id: '401' });
  await tx.create('lifecycle_states', { entity_kind: 'lead', is_initial: true, active: true, code: 'new' }, { id: '60' });
  await tx.create('communication_threads', { client_id: '300', connection_id: '900', channel_code: 'whatsapp', external_thread_id: 'external-thread' }, { id: '700' });
  return tx;
}

const leadRequest = (extra = {}) => ({
  networkId: '10', clientId: '300', branchId: '20', sourceId: '50', responsibleEmployeeId: '400',
  sourceSystem: 'landing', externalEventId: 'event-1', occurredAt: '2026-09-11T09:00:00Z', rawSource: 'utm landing',
  utmSource: 'google', utmMedium: 'cpc', utmCampaign: 'autumn', utmContent: 'banner-a', utmTerm: 'epilation',
  origin: 'integration', note: 'Первичный контакт', ...extra,
});

test('WF-02 keeps UTM/source evidence, first source and external idempotency', async () => {
  const tx = await fixture();
  const first = await leadCreate(tx, actor, leadRequest());
  const touchpoints = await tx.list('touchpoints');
  assert.equal(touchpoints.length, 1);
  assert.deepEqual(
    Object.fromEntries(['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'occurred_at', 'source_system', 'external_event_id', 'raw_source'].map(key => [key, touchpoints[0][key]])),
    { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'autumn', utm_content: 'banner-a', utm_term: 'epilation', occurred_at: '2026-09-11T09:00:00Z', source_system: 'landing', external_event_id: 'event-1', raw_source: 'utm landing' },
  );
  assert.equal(typeof touchpoints[0].evidence_json.lead_intent_digest, 'string');
  assert.equal((await tx.get('clients', '300')).first_source_id, '50');
  assert.ok(tx.locks.includes('client:10:300'));
  const replay = await leadCreate(tx, actor, leadRequest({ note: 'Первичный контакт' }));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.lead.recordID, first.lead.recordID);
  assert.equal((await tx.list('leads')).length, 1);
  assert.equal((await tx.list('touchpoints')).length, 1);
  await assert.rejects(() => leadCreate(tx, actor, leadRequest({ utmContent: 'banner-b' })), { code: 'EXTERNAL_EVENT_CONFLICT' });
  assert.equal((await tx.list('leads')).length, 1);
  await tx.create('clients', { active: true, full_name: 'Другая карточка' }, { id: '301' });
  await assert.rejects(() => leadCreate(tx, actor, leadRequest({ clientId: '301' })), { code: 'EXTERNAL_EVENT_CONFLICT' });
});

test('WF-02 includes new-client name in the external intent', async () => {
  const tx = await fixture();
  const request = leadRequest({ clientId: undefined, fullName: 'Новая Анна', contacts: [{ kind: 'phone', value: '89991234567', primary: true }], externalEventId: 'event-new-client' });
  await leadCreate(tx, actor, request);
  assert.equal((await tx.list('clients')).length, 2);
  await assert.rejects(() => leadCreate(tx, actor, { ...request, fullName: 'Другая Анна' }), { code: 'EXTERNAL_EVENT_CONFLICT' });
  assert.equal((await tx.list('leads')).length, 1);
});

test('WF-02 rejects inactive source, inactive client, and invalid responsible assignment', async () => {
  const tx = await fixture();
  await tx.update('channels', '50', { active: false });
  await assert.rejects(() => leadCreate(tx, actor, leadRequest({ externalEventId: 'event-source' })), { code: 'SOURCE_INACTIVE' });
  await tx.update('channels', '50', { active: true });
  await tx.update('clients', '300', { active: false });
  await assert.rejects(() => leadCreate(tx, actor, leadRequest({ externalEventId: 'event-client' })), { code: 'CLIENT_INACTIVE' });
  await tx.update('clients', '300', { active: true });
  await tx.update('employee_branches', '401', { active: false });
  await assert.rejects(() => leadCreate(tx, actor, leadRequest({ externalEventId: 'event-assignee' })), { code: 'EMPLOYEE_BRANCH_FORBIDDEN' });
});

test('WF-02 validates the responsible employee on the branch civil date of the event', async () => {
  const tx = await fixture();
  await tx.update('employee_branches', '401', { valid_from: '2026-09-28', valid_to: '2026-09-28' });
  await assert.rejects(() => leadCreate(tx, actor, leadRequest({ occurredAt: '2026-09-27T20:30:00Z', externalEventId: 'before-local-midnight' })), { code: 'EMPLOYEE_BRANCH_FORBIDDEN' });
  const result = await leadCreate(tx, actor, leadRequest({ occurredAt: '2026-09-27T21:30:00Z', externalEventId: 'after-local-midnight' }));
  assert.equal(result.lead.responsible_employee_id, '400');
});

test('WF-03 link_thread is explicit, scoped to the client, audited, and idempotent', async () => {
  const tx = await fixture();
  const created = await leadCreate(tx, actor, leadRequest({ externalEventId: 'event-link' }));
  const linked = await leadTransition(tx, actor, { mode: 'link_thread', leadId: created.lead.recordID, threadId: '700', expectedRevision: created.lead.revision });
  assert.deepEqual(linked.lead.communication_thread_ids, ['700']);
  assert.equal(tx.audits.at(-1).action, 'update');
  const replay = await leadTransition(tx, actor, { mode: 'link_thread', leadId: created.lead.recordID, threadId: '700', expectedRevision: linked.lead.revision });
  assert.equal(replay.duplicate, true);
  assert.deepEqual((await tx.get('leads', created.lead.recordID)).communication_thread_ids, ['700']);
  await tx.create('clients', { active: true, full_name: 'Другой' }, { id: '301' });
  await tx.create('communication_threads', { client_id: '301', connection_id: '900', channel_code: 'whatsapp', external_thread_id: 'other-thread' }, { id: '701' });
  await assert.rejects(() => leadTransition(tx, actor, { mode: 'link_thread', leadId: created.lead.recordID, threadId: '701', expectedRevision: linked.lead.revision }), { code: 'THREAD_CLIENT_MISMATCH' });
  await assert.rejects(() => leadTransition(tx, actor, { mode: 'link_thread', leadId: created.lead.recordID, threadId: '700' }), { code: 'REVISION_REQUIRED' });
});

test('communication options return only WF-18 metadata and branch-compatible connections', async () => {
  const tx = await fixture();
  await tx.create('providers', { adapter_key: 'wazzup', active: true, name: 'Wazzup' }, { id: '901' });
  const connection = structuredClone(CONNECTION_TEMPLATES.wazzup);
  await tx.create('integration_connections', { ...connection, provider_id: '901', branch_ids: ['20'], network_id: '10', enabled: false, external_account_id: 'private-account' }, { id: '902' });
  await tx.create('integration_connections', { ...connection, provider_id: '901', branch_ids: ['21'], network_id: '10', enabled: false }, { id: '903' });
  const adapters = { get: () => ({ status: () => ({ configured: false }), capabilities: () => ({ operations: ['message.send'] }) }) };
  const result = await readCommunicationOptions(tx, actor, { clientId: '300', branchId: '20', adapters });
  assert.deepEqual(result, { connections: [{ recordID: '902', name: 'Wazzup', channels: [], operations: ['message.send'], configured: false }] });
  assert.equal(JSON.stringify(result).includes('private-account'), false);
  await assert.rejects(() => readCommunicationOptions(tx, { ...actor, superuser: false, roles: ['administrator'], branches: ['21'] }, { clientId: '300', branchId: '20', adapters }), { code: 'BRANCH_FORBIDDEN' });
});

test('lead search query includes linked client name and active phone under client ACL', () => {
  const registry = { namespaceID: '1', modules: Object.fromEntries(Object.keys(definitions).map((handle, index) => [handle, { moduleID: String(index + 1000), table: 'epilaniya_read_test' }])) };
  const tx = new Transaction(null, registry, { networkId: '10' });
  const actorWithScope = { ...actor, roles: ['administrator'] };
  const built = buildReadQuery(tx, actorWithScope, 'leads', parseReadQuery('leads', new URLSearchParams({ q: 'Анна' })));
  assert.match(built.sql, /client\.id/);
  assert.match(built.sql, /full_name/);
  const byPhone = buildReadQuery(tx, actorWithScope, 'leads', parseReadQuery('leads', new URLSearchParams({ q: '7999' })));
  assert.match(byPhone.sql, /active/);
  assert.match(byPhone.sql, /normalized_value/);
  assert.ok(!byPhone.sql.includes('7999'));
});
