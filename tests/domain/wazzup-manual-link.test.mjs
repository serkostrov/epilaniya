import assert from 'node:assert/strict';
import test from 'node:test';
import { definitions } from '../../modules/domain/config.mjs';
import { readWazzupLeadChats } from '../../modules/domain/crm/wazzup-lead-chat.mjs';
import { authorizeWazzupManualReplay, linkExistingWazzupClient, readWazzupLinkContext } from '../../modules/domain/crm/wazzup-manual-link.mjs';
import { readCommunicationOptions } from '../../modules/domain/crm/crm-read.mjs';
import { configuredConnection } from '../integrations/fixtures.mjs';

const channelId = '8a587536-f1bd-4203-acb0-e898513233c2';
const chatId = '402310210';

function fixture(t) {
  const { connection } = configuredConnection();
  const apiRef = 'EPILANIYA_TEST_MANUAL_WAZZUP_API_TOKEN';
  const webhookRef = 'EPILANIYA_TEST_MANUAL_WAZZUP_WEBHOOK_SECRET';
  for (const key of [apiRef, webhookRef]) {
    const previous = process.env[key];
    process.env[key] = 'fixture-only-' + key;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  Object.assign(connection, { provider_id: '900', branch_ids: ['20'] });
  Object.assign(connection.settings_json, {
    external_api_base_url: 'https://api.wazzup24.com',
    external_channel_id: channelId,
    webhook_verification_mode: 'bearer',
    endpoints: { 'message.send': '/v3/message' },
    credentials_env: { api_token: apiRef, webhook_secret: webhookRef },
  });
  const records = {
    branches: [
      { recordID: '20', active: true, name: 'Первый' },
      { recordID: '21', active: true, name: 'Второй' },
      { recordID: '22', active: false, name: 'Закрытый' },
      { recordID: '23', network_id: '99', active: true, name: 'Другая сеть' },
    ],
    integration_connections: [{ ...connection, recordID: '100' }],
    providers: [{ recordID: '900', active: true, adapter_key: 'wazzup' }],
    clients: [{ recordID: '300', active: true, full_name: 'Тестовый клиент' }],
    leads: [
      { recordID: '500', branch_id: '20', client_id: '300' },
      { recordID: '501', branch_id: '21', client_id: '300' },
    ],
  };
  for (const [module, rows] of Object.entries(records)) {
    records[module] = rows.map(row => ({ module, network_id: '10', revision: 1, ...row }));
  }
  let sequence = 1000;
  const tx = {
    networkId: '10',
    module: handle => ({ definition: definitions[handle] }),
    async lock() {},
    async audit() {},
    async get(handle, id) {
      const row = records[handle]?.find(candidate => candidate.recordID === id);
      assert.ok(row, `Missing ${handle}/${id}`);
      return structuredClone(row);
    },
    async list(handle, { where = {}, limit = Infinity } = {}) {
      return structuredClone((records[handle] ?? []).filter(row =>
        Object.entries(where).every(([key, value]) => row[key] === value)).slice(0, limit));
    },
    async create(handle, data) {
      const row = { module: handle, network_id: '10', revision: 1, recordID: String(++sequence), ...data };
      (records[handle] ??= []).push(row);
      return structuredClone(row);
    },
    async update(handle, id, patch) {
      const row = records[handle].find(candidate => candidate.recordID === id);
      Object.assign(row, patch, { revision: row.revision + 1 });
      return structuredClone(row);
    },
  };
  const actor = {
    id: '11', networkId: '10', roles: ['epilaniya-administrator'],
    branches: ['20', '21', '22', '23'], allowedActions: ['WF-18', 'WF-03'],
    access: { readableModules: ['branches', 'clients', 'client_contacts', 'leads', 'communication_threads'] },
  };
  const query = { networkId: '10', clientId: '300', channelId, chatType: 'telegram', chatId };
  const input = {
    ...query, mode: 'wazzup_link_existing', connectionId: '100', branchId: '21',
    expectedClientRevision: 1, leads: [{ leadId: '500', expectedRevision: 1 }, { leadId: '501', expectedRevision: 1 }], confirm: true,
  };
  return { tx, actor, records, query, input };
}

test('manual chat link lists all authorized active branches and their deals without widening outbound options', async t => {
  const { tx, actor, query } = fixture(t);
  const context = await readWazzupLinkContext(tx, actor, query);
  assert.deepEqual(context.branches.map(row => row.recordID), ['20', '21']);
  assert.deepEqual(context.deals.map(row => row.recordID), ['500', '501']);
  const restricted = await readWazzupLinkContext(tx, { ...actor, branches: ['21'] }, query);
  assert.deepEqual(restricted.branches.map(row => row.recordID), ['21']);
  assert.deepEqual(restricted.deals.map(row => row.recordID), ['501']);
  assert.deepEqual(await readCommunicationOptions(tx, actor, { branchId: '21', clientId: '300' }), { connections: [] });
});

test('manual chat link saves and opens a deal outside provider branch scope and rechecks permissions on replay', async t => {
  const { tx, actor, input } = fixture(t);
  await assert.rejects(linkExistingWazzupClient(tx, actor, { ...input, branchId: '22' }), { code: 'BRANCH_INACTIVE' });
  await assert.rejects(linkExistingWazzupClient(tx, { ...actor, branches: ['20'] }, input), { code: 'BRANCH_FORBIDDEN' });
  const result = await linkExistingWazzupClient(tx, actor, input);
  assert.equal(result.branchId, '21');
  assert.deepEqual(result.leads.map(row => row.leadId), ['500', '501']);
  assert.deepEqual((await readWazzupLeadChats(tx, actor, { leadId: '501' })).chats.map(row => row.threadId), [result.threadId]);
  await authorizeWazzupManualReplay(tx, actor, input);
  await authorizeWazzupManualReplay(tx, actor, result);
  await assert.rejects(authorizeWazzupManualReplay(tx, { ...actor, branches: ['20'] }, result), { code: 'BRANCH_FORBIDDEN' });
});

test('outside the provider branch a lead chat requires one exact manual link and valid provider scope', async t => {
  const { tx, actor, records, input } = fixture(t);
  const linked = await linkExistingWazzupClient(tx, actor, { ...input, branchId: '20', leads: [] });
  records.leads[1].communication_thread_ids = [linked.threadId];
  const read = () => readWazzupLeadChats(tx, actor, { leadId: '501' });
  const [marker] = records.external_ids;
  records.external_ids = [{ ...marker, target_record_id: '301' }];
  await assert.rejects(read(), { status: 403 });
  records.external_ids = [];
  await assert.rejects(read(), { status: 403 });
  records.external_ids = [marker, { ...marker, recordID: '1009' }];
  await assert.rejects(read(), { status: 403 });
  records.external_ids = [marker];
  records.integration_connections[0].branch_ids = ['20', null];
  await assert.rejects(read(), { status: 403 });
});
