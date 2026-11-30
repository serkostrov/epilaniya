import test from 'node:test';
import assert from 'node:assert/strict';
import {selectReadyRecords} from '../../scripts/worker-selection.mjs';
import {executeScheduled} from '../../modules/domain/operations/operations.mjs';

function reader(rows, calls) {
  return async route => {
    const url = new URL(route, 'http://localhost');
    calls.push(url);
    const matching = rows.filter(row => row.state === url.searchParams.get('filter.state')
      && (!url.searchParams.has('filter.direction') || row.direction === url.searchParams.get('filter.direction'))
      && (!url.searchParams.has('to.due_at') || row.due_at < url.searchParams.get('to.due_at')));
    const offset = Number(url.searchParams.get('offset'));
    return {records: matching.slice(offset, offset + Number(url.searchParams.get('limit'))), total: matching.length};
  };
}

test('worker finds a due job after 500 older leased rows using scoped pages', async () => {
  const now = '2026-09-24T00:00:00.000Z';
  const rows = Array.from({length: 501}, (_, i) => ({recordID: String(i + 1), state: 'pending', due_at: now, lease_until: i < 500 ? '2026-09-25T00:00:00.000Z' : null}));
  rows.push({recordID: '502', state: 'pending', due_at: '2026-09-25T00:00:00.000Z'});
  const calls = [];
  const selected = await selectReadyRecords(reader(rows, calls), {handle: 'scheduled_actions', networkId: '42', states: ['pending'], before: {field: 'due_at', value: '2026-09-24T00:00:00.001Z'}, ready: row => !row.lease_until || row.lease_until <= now});
  assert.deepEqual(selected.map(row => row.recordID), ['501']);
  assert.deepEqual(calls.map(url => url.searchParams.get('offset')), ['0', '500']);
  assert.ok(calls.every(url => url.searchParams.get('networkId') === '42' && url.searchParams.get('filter.state') === 'pending'));
});

test('worker finds incoming retry after 500 deferred events without reading outbound rows', async () => {
  const rows = Array.from({length: 501}, (_, i) => ({recordID: String(i + 1), direction: 'in', state: 'retry', next_attempt_at: i < 500 ? '2026-09-25T00:00:00.000Z' : null}));
  rows.push({recordID: '502', direction: 'out', state: 'retry'});
  const calls = [];
  const selected = await selectReadyRecords(reader(rows, calls), {handle: 'integration_events', networkId: '42', states: ['retry'], filters: {direction: 'in'}, ready: row => !row.next_attempt_at || row.next_attempt_at <= '2026-09-24T00:00:00.000Z'});
  assert.deepEqual(selected.map(row => row.recordID), ['501']);
  assert.deepEqual(calls.map(url => url.searchParams.get('offset')), ['0', '500']);
  assert.ok(calls.every(url => url.searchParams.get('filter.direction') === 'in'));
});

test('WF-15 targets explicit action ID without a 10000-row list scan', async () => {
  let listed = false;
  const tx = {
    get: async (_handle, id) => ({recordID: id, state: 'pending', due_at: '2999-01-01T00:00:00.000Z'}),
    list: async () => { listed = true; throw new Error('must not list'); },
  };
  assert.deepEqual(await executeScheduled(tx, {}, {actionId: '10001'}, {}), {processed: []});
  assert.equal(listed, false);
});

test('WF-15 refuses an out-of-scope source before claiming its job', async () => {
  let updated = false;
  const tx = {
    get: async (handle, id) => handle === 'scheduled_actions'
      ? {recordID: id, network_id: '42', state: 'pending', due_at: '2020-01-01T00:00:00.000Z', entity_kind: 'clients', record_id: '77'}
      : {recordID: '77', network_id: '43'},
    lock: async () => {},
    update: async () => { updated = true; },
  };
  await assert.rejects(executeScheduled(tx, {networkId: '42', branches: []}, {actionId: '10001'}, {}), error => error.code === 'NETWORK_FORBIDDEN');
  assert.equal(updated, false);
});
