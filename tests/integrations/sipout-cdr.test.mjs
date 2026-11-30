import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadSipoutCdrSources, sipoutCdrEnvelope } from '../../modules/integrations/sipout-cdr.mjs';
import { latestOpenSipoutLead } from '../../modules/integrations/sipout-cdr-routing.mjs';

export const cdrSource = {
  networkId: '10', connectionId: '100', accountId: 'test-account',
  apiKeyEnv: 'EPILANIYA_SIPOUT_API_TOKEN',
  apiKeySha256: createHash('sha256').update('fixture-secret-never-persist').digest('hex'),
  cutoverAt: '2026-11-11T00:00:00.000Z', timeZone: 'Europe/Moscow',
};

test('SipOut CDR source is opt-in with a private account/key pin', () => {
  assert.deepEqual(loadSipoutCdrSources({}), []);
  const dir = mkdtempSync(join(tmpdir(), 'ep012-cdr-config-'));
  try {
    const file = join(dir, 'cdr.json');
    writeFileSync(file, JSON.stringify({ version: 1, sources: [cdrSource] }), { mode: 0o600 });
    assert.deepEqual(loadSipoutCdrSources({ EPILANIYA_SIPOUT_CDR_CONFIG_FILE: file }), [cdrSource]);
    chmodSync(file, 0o644);
    assert.throws(() => loadSipoutCdrSources({ EPILANIYA_SIPOUT_CDR_CONFIG_FILE: file }), { code: 'SIPOUT_CDR_CONFIG_INVALID' });
  } finally { rmSync(dir, { recursive: true }); }
});

test('SipOut CDR records outgoing attempts and does not infer missed inbound calls', () => {
  const from = Date.parse(cdrSource.cutoverAt), through = from + 300000;
  const row = { callid: 'fixture-call', ts: from / 1000 + 60, duration: 45, answer: true, direction: 'out', called: '+15555550123', caller: '101' };
  const parse = value => sipoutCdrEnvelope(value, { accountId: cdrSource.accountId, from, through });
  assert.equal(parse(row).payload.external_call_id, 'fixture-call');
  assert.equal(parse(row).payload.phone_raw, '+15555550123');
  assert.equal(parse(row).payload.started_at, '2026-11-11T00:01:00.000Z');
  assert.equal(parse(row).payload.employee_external_id, '101');
  const inbound = parse({ ...row, direction: 'in', caller: '+15555550124' }).payload;
  assert.equal(inbound.phone_raw, '+15555550124');
  assert.equal(inbound.employee_external_id, undefined);
  for (const patch of [
    { answer: false, direction: 'in' }, { answer: '0', direction: 'in' },
    { ts: from / 1000 - 1 }, { ts: through / 1000 },
  ]) assert.equal(parse({ ...row, ...patch }), null);
  for (const patch of [{ answer: 'unknown' }, { direction: 'unknown' }, { duration: 'bad' }, { callid: '../other' }]) {
    assert.throws(() => parse({ ...row, ...patch }), { code: 'SIPOUT_CDR_ROW_UNMAPPED' });
  }
  const unanswered = parse({ ...row, answer: false });
  assert.equal(unanswered.payload.state, 'unanswered');
  assert.equal(unanswered.payload.duration_seconds, undefined);
  assert.equal(parse({ ...row, answer: 'true' }).payload.phone_raw, '+15555550123');
  assert.equal(parse({ ...row, called: 'hidden' }).payload.phone_raw, undefined);
  assert.equal(parse({ ...row, called: '+1 (555) 555-0123' }).payload.phone_raw, '+15555550123');
  assert.equal(parse({ ...row, note_cnt: 9 }).event_id, parse(row).event_id);
});

test('SipOut routing chooses latest open deal created before call, with stable bigint ordering', async () => {
  const actor = { networkId: '10', superuser: true };
  const rows = [
    { recordID: '8000000000000000001', stage_id: '50', createdAt: '2026-11-11T00:00:00Z' },
    { recordID: '8000000000000000002', stage_id: '50', createdAt: '2026-11-11T00:00:00Z' },
    { recordID: '8000000000000000003', stage_id: '51', createdAt: '2026-11-11T00:01:00Z' },
    { recordID: '8000000000000000004', stage_id: '50', createdAt: '2026-11-11T00:04:00Z' },
  ].map(row => ({ ...row, network_id: '10', client_id: '30', branch_id: '20', module: 'leads' }));
  const tx = {
    networkId: '10', lock: async () => {},
    get: async (handle, id) => handle === 'clients'
      ? { recordID: '30', network_id: '10', active: true, module: handle }
      : { network_id: '10', entity_kind: 'lead', active: true, is_terminal: id === '51' },
    list: async () => rows,
  };
  const result = await latestOpenSipoutLead(tx, actor, { clientId: '30', branchId: '20', startedAt: '2026-11-11T00:02:00Z' });
  assert.equal(result.recordID, '8000000000000000002');
});
