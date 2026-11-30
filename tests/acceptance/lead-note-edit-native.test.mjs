import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import {ROOT, settings} from '../../modules/domain/config.mjs';
import {Database} from '../../modules/domain/store.mjs';
import {createServer} from '../../modules/domain/server.mjs';
import {verifyLeadNoteEditInBrowser} from './lead-note-edit-browser.mjs';

const enabled = process.env.EPILANIYA_LEAD_NOTE_NATIVE_E2E === '1';
const runtime = path.join(ROOT, '.runtime');
const read = async file => JSON.parse(await fs.readFile(file));
const oldText = 'Давнее примечание вымышленной сделки';
const newText = 'Новое примечание вымышленной сделки';
const foreignText = 'Примечание другого автора';
const startedAt = '2025-08-20T09:00:00.000Z';

async function setup(db, operatorId) {
  return db.transaction(async tx => {
    const network = await tx.create('networks', {code: 'TEST_NOTE_' + randomUUID(), name: 'Тест примечаний',
      base_currency: 'RUB', timezone: 'Europe/Moscow', active: true});
    tx.networkId = network.recordID;
    const city = await tx.create('cities', {code: 'TEST_NOTE', name: 'Тестовый город', timezone: 'Europe/Moscow', active: true});
    const branch = async (code, name) => tx.create('branches', {code, name, city_id: city.recordID,
      address: 'Тестовый адрес', timezone: 'Europe/Moscow', opening_hours_json: {}, active: true});
    const branchA = await branch('NOTE_A', 'Тестовый филиал А');
    const branchB = await branch('NOTE_B', 'Тестовый филиал Б');
    const position = await tx.create('positions', {code: 'TEST_NOTE', name: 'Тестовая должность', active: true});
    const client = await tx.create('clients', {active: true, full_name: 'Вымышленный клиент'});
    const source = await tx.create('channels', {code: 'TEST_NOTE', name: 'Тестовая сделка', is_direct: true, is_unknown: false, active: true});
    const stage = await tx.create('lifecycle_states', {entity_kind: 'lead', code: 'test_note', name: 'Тест примечаний',
      sort_order: '1', is_initial: true, is_terminal: false, occupies_slot: false, counts_as_attended: false, active: true});
    const createLead = branchId => tx.create('leads', {client_id: client.recordID, branch_id: branchId,
      stage_id: stage.recordID, source_id: source.recordID, origin: 'admin'});
    const lead = await createLead(branchA.recordID);
    const sameBranchLead = await createLead(branchA.recordID);
    const otherBranchLead = await createLead(branchB.recordID);
    return {networkId: network.recordID, leadId: lead.recordID, sameBranchLeadId: sameBranchLead.recordID,
      otherBranchLeadId: otherBranchLead.recordID, branchA: branchA.recordID, branchB: branchB.recordID, position: position.recordID};
  }, {actorId: operatorId});
}

async function issueAuthor(db, operatorToken, operatorId, f) {
  const unique = randomUUID();
  const email = `note-author-${unique}@epilaniya.local`;
  const invoke = async (endpoint, method, value) => {
    const response = await fetch(`${settings().corteza}/api${endpoint}`, {method,
      headers: {authorization: `Bearer ${operatorToken}`, 'content-type': 'application/json'},
      body: JSON.stringify(value)});
    const raw = await response.text();
    const result = raw ? JSON.parse(raw) : {};
    assert.ok(response.ok && !result.error, `${method} ${endpoint} returned ${response.status}: ${JSON.stringify(result.error)}`);
    return result.response;
  };
  const user = await invoke('/system/users/', 'POST', {email, name: 'Вымышленный автор', emailConfirmed: true});
  const roleName = `TEST — примечания ${unique}`;
  const roleHandle = `test-note-${unique}`;
  const labels = editableModules => ({'epilaniya-namespace': db.registry.namespaceID,
    'epilaniya-access': JSON.stringify({readableModules: ['networks', 'branches', 'clients', 'leads',
      'channels', 'lifecycle_states', 'lifecycle_transitions', 'employees', 'sales_tasks'],
    editableModules, operations: [], ownEmployeeOnly: false, allEmployees: false, allBranches: false})});
  const role = await invoke('/system/roles/', 'POST', {handle: roleHandle, name: roleName, labels: labels(['leads'])});
  await invoke(`/system/roles/${role.roleID}/member/${user.userID}`, 'POST', {});
  await invoke(`/automation/permissions/${role.roleID}/rules`, 'PATCH', {rules: [{roleID: role.roleID,
    resource: `corteza::automation:workflow/${db.registry.workflows['WF-03'].workflowID}`, operation: 'execute', access: 'allow'}]});
  const assigned = await db.transaction(async tx => {
    const employee = await tx.create('employees', {user_id: user.userID, full_name: 'Вымышленный автор',
      position_id: f.position, status: 'active'});
    return tx.create('employee_branches', {employee_id: employee.recordID, branch_id: f.branchA,
      valid_from: '2020-01-01', active: true, can_receive_visits: false});
  }, {actorId: operatorId, networkId: f.networkId});
  const output = path.join(runtime, `note-author-${unique}.json`);
  let token;
  try {
    execFileSync('python3', [path.join(ROOT, 'scripts/runtime/runtime.py'), 'issue-token', '--user', email, '--output', output],
      {cwd: ROOT, stdio: 'ignore'});
    token = (await read(output)).access_token;
  } finally {
    await fs.rm(output, {force: true});
  }
  return {id: user.userID, token, assigned, async setWritable(canWrite) {
    const endpoint = `/system/roles/${role.roleID}`;
    const current = await invoke(endpoint, 'GET');
    return invoke(endpoint, 'PUT',
      {handle: roleHandle, name: roleName, labels: labels(canWrite ? ['leads'] : []), updatedAt: current.updatedAt});
  }};
}

test('native WF-03 edits old and new notes with exact author, branch, version and audit', {skip: !enabled, timeout: 230000}, async t => {
  const env = await read(path.join(runtime, 'environment.json'));
  const dsn = new URL(settings().database);
  assert.equal(env.project_root, ROOT);
  assert.equal(dsn.hostname, '127.0.0.1');
  assert.equal(Number(dsn.port), env.postgres_port);
  assert.equal(settings().corteza, `http://127.0.0.1:${env.corteza_port}`);
  assert.ok([env.postgres_port, env.corteza_port, env.domain_port].every(port => port >= 20000));
  const operatorToken = (await read(path.join(runtime, 'admin-token.json'))).access_token;
  const operatorId = String(JSON.parse(Buffer.from(operatorToken.split('.')[1], 'base64url')).sub);
  const db = new Database();
  t.after(() => db.close());
  const f = await setup(db, operatorId);
  const author = await issueAuthor(db, operatorToken, operatorId, f);
  const initial = await db.transaction(tx => tx.create('audit_events', {actor_id: author.id, entity_kind: 'leads',
    record_id: f.leadId, action_code: 'add_note', occurred_at: startedAt, reason: oldText,
    correlation_id: 'TEST_NOTE_LEGACY', source_system: 'epilaniya-domain'}), {actorId: author.id, networkId: f.networkId});
  let backend;
  const stop = async () => {
    if (!backend) return;
    await new Promise(resolve => backend.server.close(resolve));
    await backend.db.close();
    backend = undefined;
  };
  const start = async factory => {
    await stop();
    backend = await factory();
    await new Promise((resolve, reject) => backend.server.once('error', reject).listen(env.domain_port, '127.0.0.1', resolve));
  };
  t.after(stop);
  await start(createServer);
  const domain = `http://127.0.0.1:${env.domain_port}`;
  const workflowUrl = `${settings().corteza}/api/automation/workflows/${db.registry.workflows['WF-03'].workflowID}`;
  const nativeHeaders = {authorization: `Bearer ${operatorToken}`, 'content-type': 'application/json'};
  const readWorkflow = async () => {
    const result = await (await fetch(workflowUrl, {headers: nativeHeaders})).json();
    assert.ok(result.response?.workflowID, JSON.stringify(result.error));
    return result.response;
  };
  const saveWorkflow = async workflow => {
    const result = await (await fetch(workflowUrl, {method: 'PUT', headers: nativeHeaders, body: JSON.stringify(workflow)})).json();
    assert.ok(result.response?.workflowID, JSON.stringify(result.error));
  };
  const workflow = await readWorkflow();
  const oldCallback = 'http://127.0.0.1:18083/internal/workflows/WF-03';
  const callback = domain + '/internal/workflows/WF-03';
  const serialized = JSON.stringify(workflow);
  if (serialized.includes(oldCallback)) {
    assert.equal(serialized.split(oldCallback).length, 2);
    await saveWorkflow(JSON.parse(serialized.replace(oldCallback, callback)));
    t.after(async () => {
      const current = await readWorkflow();
      await saveWorkflow(JSON.parse(JSON.stringify(current).replace(callback, oldCallback)));
    });
  }
  assert.ok(JSON.stringify(await readWorkflow()).includes(callback));
  const http = async (url, bearer, options = {}) => {
    const response = await fetch(domain + url, {...options, headers: {authorization: `Bearer ${bearer}`,
      accept: 'application/json', ...options.headers}});
    return {status: response.status, body: await response.json()};
  };
  const action = (request, bearer = author.token, operationKey = randomUUID()) => http('/v1/actions/WF-03', bearer, {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({request: {networkId: f.networkId, leadId: f.leadId, ...request}, operationKey}),
  });
  const timeline = (bearer = author.token, leadId = f.leadId) => http(`/v1/leads/${leadId}/timeline?networkId=${f.networkId}`, bearer);
  const response = (value, status) => {assert.equal(value.status, status, JSON.stringify(value.body)); return value.body;};
  const note = (data, id) => data.events.find(event => event.id === `lead_note:${id}`);
  const newNote = response(await action({mode: 'add_note', text: newText}), 200).result.note.recordID;
  const foreign = response(await action({mode: 'add_note', text: foreignText}, operatorToken), 200).result.note.recordID;
  assert.equal(note(response(await timeline(), 200), initial.recordID).data.noteRevision, initial.recordID);
  const edit = (noteId, text, expectedNoteRevision = noteId) => ({mode: 'edit_note', noteId, text, expectedNoteRevision});
  const pinned = response(await action({mode: 'set_note_pin', noteId: initial.recordID, pinned: true, expectedPinRevision: null}), 200);
  const key = randomUUID();
  const prior = edit(initial.recordID, 'Первое изменение давнего примечания');
  const saved = response(await action(prior, author.token, key), 200);
  assert.equal(response(await action(prior, author.token, key), 200).operationId, saved.operationId);
  assert.equal(response(await action({...prior, text: 'Другой текст'}, author.token, key), 409).error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(response(await action(prior), 409).error.code, 'NOTE_EDIT_CONFLICT');
  assert.equal(response(await action(edit(foreign, 'Чужое изменение')), 403).error.code, 'NOTE_EDIT_FORBIDDEN');
  assert.equal(response(await action({...edit(initial.recordID, 'Подмена сделки'), leadId: f.sameBranchLeadId}), 404).error.code, 'NOTE_NOT_FOUND');
  assert.equal(response(await action({...edit(initial.recordID, 'Чужой филиал'), leadId: f.otherBranchLeadId}), 403).error.code, 'BRANCH_FORBIDDEN');
  assert.equal(response(await action({...prior, stateId: '10'}), 422).error.code, 'INVALID_NOTE_EDIT');
  const sameRevision = [edit(newNote, 'Изменение из вкладки А'), edit(newNote, 'Изменение из вкладки Б')];
  const results = await Promise.all(sameRevision.map(request => action(request)));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const data = response(await timeline(), 200);
  const old = note(data, initial.recordID);
  assert.equal(old.occurredAt, startedAt);
  assert.equal(old.data.authorId, author.id);
  assert.equal(old.data.body, prior.text);
  assert.equal(old.data.canEdit, true);
  assert.equal(old.data.pinRevision, pinned.result.pinRevision);
  assert.deepEqual(data.pinnedNotes[0], old);
  assert.equal(note(data, foreign).data.canEdit, false);
  assert.equal(note(data, newNote).data.body, sameRevision[results.findIndex(result => result.status === 200)].text);
  assert.equal(data.events.some(event => event.kind === 'edit_note'), false);

  if (process.env.EPILANIYA_LEAD_NOTE_BROWSER_E2E === '1')
    await verifyLeadNoteEditInBrowser({db, frontendRoot: new URL('../../frontend/', import.meta.url),
      domain, dsn: settings().database, corteza: settings().corteza, fixture: f, author, operatorToken,
      old: prior.text, note: old, foreignText});

  const compat = process.env.EPILANIYA_LEAD_NOTE_COMPAT_SOURCE;
  if (compat) {
    const before = response(await timeline(), 200);
    const server = await import(pathToFileURL(path.resolve(compat, 'modules/domain/server.mjs')));
    await start(server.createServer);
    const restored = response(await timeline(), 200);
    const oldNote = note(restored, initial.recordID);
    assert.equal(oldNote.data.canEdit, false);
    assert.equal(oldNote.data.body, note(before, initial.recordID).data.body);
    assert.equal(oldNote.occurredAt, startedAt);
    assert.deepEqual(restored.pinnedNotes.map(entry => entry.id), before.pinnedNotes.map(entry => entry.id));
    assert.equal(response(await action(prior, author.token, key), 200).operationId, saved.operationId);
    assert.equal(response(await action(edit(initial.recordID, 'Новая запись после отката', oldNote.data.noteRevision)), 409).error.code,
      'NOTE_EDIT_UNAVAILABLE');
    await start(createServer);
    assert.equal(note(response(await timeline(), 200), initial.recordID).data.noteRevision, oldNote.data.noteRevision);
  }

  await author.setWritable(false);
  assert.equal(note(response(await timeline(), 200), initial.recordID).data.canEdit, false);
  response(await action(prior, author.token, key), 403);
  await author.setWritable(true);
  await db.transaction(async tx => {
    await tx.update('employee_branches', author.assigned.recordID, {active: false});
    await tx.create('employee_branches', {employee_id: author.assigned.employee_id, branch_id: f.branchB, valid_from: '2020-01-01',
      active: true, can_receive_visits: false});
  }, {actorId: operatorId, networkId: f.networkId});
  response(await action(prior, author.token, key), 403);
  response(await timeline(), 404);
  response(await timeline(author.token, f.otherBranchLeadId), 200);
  await db.transaction(async tx => {
    const events = await tx.list('audit_events', {where: {entity_kind: 'leads', record_id: f.leadId}});
    const original = events.find(event => event.recordID === initial.recordID);
    const editEvent = events.find(event => event.recordID === saved.result.noteRevision);
    assert.equal(original.reason, oldText);
    assert.equal(original.occurred_at, startedAt);
    assert.equal(editEvent.actor_id, author.id);
    assert.equal(editEvent.operation_id, saved.operationId);
    assert.deepEqual(editEvent.before_json, {noteId: initial.recordID, revision: initial.recordID, body: oldText});
    assert.deepEqual(editEvent.after_json, {noteId: initial.recordID, body: prior.text});
    assert.equal((await tx.get('leads', f.leadId)).revision, 1);
    for (const handle of ['messages', 'scheduled_actions', 'visits', 'money_movements'])
      assert.deepEqual(await tx.list(handle, {limit: 1}), []);
  }, {actorId: operatorId, networkId: f.networkId});
});
