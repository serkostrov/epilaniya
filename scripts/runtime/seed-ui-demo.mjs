// Repeatable browser fixtures created through ordinary operator workflows only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {ROOT, settings} from '../../modules/domain/config.mjs';

const state = path.join(ROOT, '.runtime');
const read = name => JSON.parse(fs.readFileSync(path.join(state, name), 'utf8'));
const fixture = read('test-fixture.json');
const operator = read('frontend-operator.json');
const token = read('frontend-operator-token.json').access_token;
const planPath = path.join(state, 'ui-demo.json');
const base = `http://127.0.0.1:${settings().port}`;

async function api(route, data) {
  const response = await fetch(base + route, {
    method: data ? 'POST' : 'GET',
    headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'},
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(125000),
  });
  const result = await response.json();
  if (!response.ok || result.error) {
    throw new Error(`${route.split('?')[0]}: ${result.error?.code ?? response.status} — ${result.error?.message ?? 'Request failed'}`);
  }
  return result;
}

const route = (handle, id = '') => `/v1/records/${handle}${id ? `/${id}` : ''}?networkId=${fixture.networkId}`;
async function list(handle) {
  const records = [];
  for (let offset = 0; ; offset += 100) {
    const page = await api(`${route(handle)}&limit=100&offset=${offset}`);
    records.push(...page.records);
    if (records.length >= page.total) return records;
  }
}
const command = (code, key, request) => api(`/v1/actions/${code}`, {operationKey: key, request});
const overlaps = (start, end, record) => Date.parse(start) < Date.parse(record.ends_at) && Date.parse(end) > Date.parse(record.starts_at);
function save(plan) {
  fs.writeFileSync(`${planPath}.tmp`, JSON.stringify(plan, null, 2) + '\n', {mode: 0o600});
  fs.chmodSync(`${planPath}.tmp`, 0o600);
  fs.renameSync(`${planPath}.tmp`, planPath);
}

assert.equal(operator.testOnly, true, 'A dedicated TEST operator is required');
assert.equal(operator.networkId, fixture.networkId, 'Operator and fixture must belong to the same network');
assert.deepEqual(operator.branchIds, [fixture.branchA], 'The demo operator must be restricted to branch A');
const [network, schema, forbiddenBranch] = await Promise.all([
  api(route('networks', fixture.networkId)),
  api(`/v1/schema?networkId=${fixture.networkId}`),
  fetch(base + route('branches', fixture.branchB), {headers: {authorization: `Bearer ${token}`}}),
]);
assert.ok(network.code.startsWith('TEST_') && network.active, 'Demo data requires the active TEST network');
assert.equal(schema.actor.superuser, false, 'Demo data must use ordinary operator permissions');
assert.deepEqual(schema.actor.branches, [fixture.branchA]);
assert.equal(forbiddenBranch.status, 404, 'Cross-branch records must remain hidden');
const [connections, service, intervals, reservations] = await Promise.all([
  list('integration_connections'), api(route('services', fixture.serviceId)), list('work_intervals'), list('reservations'),
]);
assert.ok(connections.every(connection => !connection.enabled), 'External integrations must remain disabled');

let plan = fs.existsSync(planPath) ? read('ui-demo.json') : null;
if (plan) {
  assert.equal(plan.version, 1);
  assert.equal(plan.networkId, fixture.networkId, 'The saved demo plan belongs to another network');
  assert.equal(plan.operatorId, operator.userId, 'The saved demo plan belongs to another operator');
} else {
  const tomorrow = new Date();
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  tomorrow.setUTCHours(9, 0, 0, 0);
  const duration = Number(service.duration_minutes) * 60000;
  assert.ok(duration > 0 && duration <= 3600000, 'Unexpected fixture service duration');
  const slots = [];
  for (let hour = 0; hour < 9 && slots.length < 6; hour++) {
    const startsAt = new Date(tomorrow.getTime() + hour * 3600000).toISOString();
    const endsAt = new Date(Date.parse(startsAt) + duration).toISOString();
    const available = [['employee_id', fixture.employeeId], ['resource_id', fixture.resourceId]].every(([field, id]) => {
      const relevant = intervals.filter(interval => interval.branch_id === fixture.branchA && interval[field] === id);
      return relevant.some(interval => interval.kind === 'work' && interval.starts_at <= startsAt && interval.ends_at >= endsAt)
        && !relevant.some(interval => interval.kind !== 'work' && overlaps(startsAt, endsAt, interval))
        && !reservations.some(reservation => reservation[field] === id && reservation.state !== 'released'
          && (!reservation.hold_expires_at || Date.parse(reservation.hold_expires_at) > Date.now())
          && overlaps(startsAt, endsAt, reservation));
    });
    if (available) slots.push(startsAt);
  }
  assert.equal(slots.length, 6, 'Six free work slots are required; the script will not move existing appointments');
  const names = ['Анна Тестовая', 'Мария Демонстрационная', 'Елена Учебная', 'Ольга Примерная', 'Ирина Макетная', 'Дарья Проверочная'];
  plan = {
    version: 1, testOnly: true, networkId: fixture.networkId, operatorId: operator.userId,
    branchId: fixture.branchA, day: tomorrow.toISOString().slice(0, 10),
    clients: names.map((fullName, index) => ({
      key: `ui-demo:v1:${fixture.networkId}:client:${index + 1}`,
      request: {
        networkId: fixture.networkId, fullName,
        note: 'TEST — вымышленный клиент для проверки интерфейса. Не связываться с получателем.',
        responsibleEmployeeId: operator.employeeId,
        sourceId: index % 2 ? fixture.laterChannelId : fixture.channelId,
        contacts: [{kind: 'phone', value: `+79990000${String(index + 1).padStart(3, '0')}`, primary: true},
          {kind: 'email', value: `demo-client-${index + 1}@example.test`}],
      },
    })),
    visits: slots.map((startsAt, index) => ({
      key: `ui-demo:v1:${fixture.networkId}:visit:${tomorrow.toISOString().slice(0, 10)}:${index + 1}`,
      clientIndex: index,
      request: {
        networkId: fixture.networkId, branchId: fixture.branchA,
        employeeId: fixture.employeeId, resourceId: fixture.resourceId,
        startsAt, items: [{serviceId: fixture.serviceId, quantity: '1'}],
        policyId: fixture.bookingPolicyId, sourceId: index % 2 ? fixture.laterChannelId : fixture.channelId,
        origin: 'admin', note: 'TEST — демонстрационная запись, реальное посещение не планируется.',
      },
    })),
  };
  // Dates, payloads and keys are persisted before commands; retry uses the same requests.
  save(plan);
}
for (const item of plan.clients) {
  const result = await command('WF-01', item.key, item.request);
  item.recordID = result.result.client.recordID;
  save(plan);
}
for (const item of plan.visits) {
  item.request.clientId ??= plan.clients[item.clientIndex].recordID;
  save(plan);
  const result = await command('WF-04', item.key, item.request);
  item.recordID = result.result.visit.recordID;
  save(plan);
}
const [clients, visits] = await Promise.all([
  Promise.all(plan.clients.map(item => api(route('clients', item.recordID)))),
  Promise.all(plan.visits.map(item => api(route('visits', item.recordID)))),
]);
assert.ok(clients.every(client => client.note?.startsWith('TEST')));
assert.ok(visits.every(visit => visit.branch_id === fixture.branchA && visit.note?.startsWith('TEST')));
const sorted = [...visits].sort((a, b) => a.starts_at.localeCompare(b.starts_at));
assert.ok(sorted.every((visit, index) => index === 0 || sorted[index - 1].ends_at <= visit.starts_at));
plan.verifiedAt = new Date().toISOString();
save(plan);
console.log(JSON.stringify({passed: true, testOnly: true, clients: clients.length, visits: visits.length,
  day: plan.day, branchId: fixture.branchA, workflows: ['WF-01', 'WF-04'], crossBranchDenied: true,
  integrationsDisabled: true, plan: '.runtime/ui-demo.json'}, null, 2));
