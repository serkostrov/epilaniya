import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { createSipoutUserApiClient } from '../../modules/integrations/sipout.mjs';
import { IntegrationError } from '../../modules/integrations/errors.mjs';

const apiKey = 'test-only-key&method=peer +?#%';
const period = { ds: '01.09.2026', de: '02.09.2026' };
const success = data => ({ status: 200, json: async () => ({ result: 'ok', data }) });
const balance = { list: [{ inn: null, balance: '12.50', limit: '0.00', name: 'Test' }], summary: { balance: 12.5, limit: 0 } };

function clientWith(fetchImpl, options = {}) {
  return createSipoutUserApiClient({ apiKey, fetchImpl, ...options });
}

function isSafeError(code, forbidden = [apiKey, encodeURIComponent(apiKey), 'https://lk.sipout.net/userapi/', 'private-body', 'private-password']) {
  return error => {
    assert.ok(error instanceof IntegrationError);
    assert.equal(error.code, code);
    assert.equal(error.effect, 'none');
    assert.equal(error.cause, undefined);
    const rendered = `${inspect(error, { showHidden: true, depth: 10 })}\n${JSON.stringify(error)}`;
    for (const value of forbidden) assert.ok(!rendered.includes(value), `Error leaked a forbidden value`);
    return true;
  };
}

test('SipOut construction is inert and exposes only fixed reads without the key', () => {
  const client = clientWith(() => { assert.fail('Construction must not fetch'); });
  assert.deepEqual(Object.keys(client).sort(), ['findCallId', 'getBalance', 'listCalls', 'listConnectedNumbers', 'listPeers'].sort());
  assert.equal(Object.isFrozen(client), true);
  assert.ok(!inspect(client, { showHidden: true }).includes(apiKey));
  for (const options of [{ apiKey: '' }, { timeoutMs: 0 }, { timeoutMs: Infinity }, { fetchImpl: null }]) {
    assert.throws(() => clientWith(async () => success(balance), options), isSafeError('SIPOUT_INVALID_INPUT'));
  }
});

test('SipOut balance uses its fixed HTTPS endpoint, escaped query auth and no cookies or redirects', async () => {
  let count = 0;
  const client = clientWith(async (url, options) => {
    count++;
    const parsed = new URL(url);
    assert.equal(parsed.origin + parsed.pathname, 'https://lk.sipout.net/userapi/');
    assert.deepEqual([...parsed.searchParams], [['key', apiKey], ['method', 'balance'], ['action', 'get']]);
    assert.equal(parsed.hash, '');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
    assert.deepEqual(options.headers, { accept: 'application/json' });
    assert.equal(options.body, undefined);
    assert.ok(options.signal instanceof AbortSignal);
    return success({ ...balance, private: 'private-body' });
  });
  assert.deepEqual(await client.getBalance(), balance);
  assert.equal(count, 1);
});

test('SipOut connected numbers return only documented fields and preserve count type', async () => {
  const number = { did: '70000000000', user_comment: 'Test number', status: '1', sign: false };
  const client = clientWith(async url => {
    const query = new URL(url).searchParams;
    assert.equal(query.get('method'), 'did');
    assert.equal(query.get('action'), 'connected_list');
    return success({ cnt: '1', list: [{ ...number, secret: 'private-body' }], token: apiKey });
  });
  assert.deepEqual(await client.listConnectedNumbers(), { cnt: '1', list: [number] });
});

test('SipOut peers use an allowlist that drops credential and nested unknown fields', async () => {
  const peer = { number: '101', descr: 'Test operator', sip_login: 'test-101', type: 'browser', enabled: true };
  const client = clientWith(async url => {
    assert.equal(new URL(url).searchParams.get('method'), 'peer');
    assert.equal(new URL(url).searchParams.get('action'), 'list');
    return success({ cnt: 1, sip_password: 'private-password', list: [{
      ...peer, sip_password: 'private-password', ext_auth_str: 'private-body', api_key: apiKey,
      SIP_PASSWORD: 'private-password', credentials: { key: apiKey }, IMSI: 'unneeded-identifier',
    }] });
  });
  assert.deepEqual(await client.listPeers(), { cnt: 1, list: [peer] });
});

test('SipOut CDR escapes optional filters and preserves source time, direction and numeric types', async () => {
  const row = {
    date: '01.09.2026 12:34:56', cnam: 'Test', caller: '70000000000', called: '101',
    duration: 0, direction: 'provider-future-direction', type: 'исходящий', answer: false,
    note_cnt: 0, callid: 'test-call', ts: 1788255296.125,
  };
  const filters = { ...period, caller: '+70000000000', called: '101&action=remove', duration: 0, max_duration: 180, peer_descr: 'Тест & +?#', call_type: 'unknown-source-enum' };
  const client = clientWith(async url => {
    const query = new URL(url).searchParams;
    assert.equal(query.get('method'), 'call_stat');
    assert.equal(query.get('action'), 'get_list');
    assert.equal(query.getAll('action').length, 1);
    for (const [key, value] of Object.entries(filters)) assert.equal(query.get(key), String(value));
    return success({ list: [{ ...row, recording_url: 'private-body', sip_password: 'private-password' }] });
  });
  assert.deepEqual(await client.listCalls(filters), { list: [row] });
  const stringTimestampClient = clientWith(async () => success({ list: [{ ...row, ts: '1788255296.125', direction: 'in' }] }));
  const source = await stringTimestampClient.listCalls(period);
  assert.equal(source.list[0].ts, '1788255296.125');
  assert.equal(source.list[0].date, row.date);
});

test('SipOut call lookup uses multipart POST and never puts phone or timestamps in the URL', async () => {
  const input = { start_time: 1788255296.125, phone: '+70000000000&method=peer', direction: 'in', end_time: 1788255396 };
  const client = clientWith(async (url, options) => {
    assert.deepEqual([...new URL(url).searchParams], [['key', apiKey], ['method', 'crm'], ['action', 'find_callid']]);
    assert.equal(options.method, 'POST');
    assert.ok(options.body instanceof FormData);
    assert.equal(options.headers['content-type'], undefined); // fetch supplies the multipart boundary.
    assert.deepEqual(Object.fromEntries(options.body), Object.fromEntries(Object.entries(input).map(([key, value]) => [key, String(value)])));
    return success({ callid: 'test-call', secret: 'private-body' });
  });
  assert.deepEqual(await client.findCallId(input), { callid: 'test-call' });
});

test('SipOut rejects unknown actions/parameters and missing required inputs before fetch', async () => {
  const client = clientWith(() => { assert.fail('Invalid input must not fetch'); });
  for (const input of [undefined, {}, { ds: period.ds }, { ...period, action: 'remove' }, { ...period, key: 'other-key' }, { ...period, ds: '2026-09-01' }, { ...period, caller: {} }]) {
    await assert.rejects(client.listCalls(input), isSafeError('SIPOUT_INVALID_INPUT'));
  }
  for (const input of [{}, { start_time: 1, phone: 'test' }, { start_time: 1, phone: 'test', direction: 'in', action: 'new' }]) {
    await assert.rejects(client.findCallId(input), isSafeError('SIPOUT_INVALID_INPUT'));
  }
  await assert.rejects(client.getBalance({ signal: {} }), isSafeError('SIPOUT_INVALID_INPUT'));
});

test('SipOut bad envelopes discard both err and err_text even when they contain credentials', async () => {
  const client = clientWith(async () => ({ status: 200, json: async () => ({ result: 'bad', err: apiKey, err_text: 'private-body private-password', data: balance }) }));
  await assert.rejects(client.getBalance(), isSafeError('SIPOUT_API_ERROR'));
});

test('SipOut HTTP failures never read or retain the response body', async () => {
  for (const status of [302, 401, 403, 429, 500]) {
    const client = clientWith(async () => ({ status, json: () => { assert.fail('Error bodies must not be read'); } }));
    await assert.rejects(client.getBalance(), error => {
      isSafeError('SIPOUT_HTTP_ERROR')(error);
      assert.equal(error.retryable, status === 429 || status >= 500);
      assert.deepEqual(error.details, { status });
      return true;
    });
  }
});

test('SipOut transport errors cannot inject their message, cause, details or API key', async () => {
  const client = clientWith(async url => {
    const error = new IntegrationError('INJECTED_CODE', `private-body ${url}`, { details: { sip_password: 'private-password', key: apiKey } });
    error.cause = new Error('private-password');
    throw error;
  });
  await assert.rejects(client.getBalance(), isSafeError('SIPOUT_REQUEST_FAILED'));
});

test('SipOut malformed JSON/envelopes and malformed projections are sanitized', async () => {
  for (const envelope of [null, [], {}, { result: true, data: balance }, { result: 'ok', data: null }, { result: 'ok', data: [] }, { result: 'ok', data: {} }, { result: 'ok', data: { ...balance, list: 'private-body' } }, { result: 'ok', data: { ...balance, summary: {} } }]) {
    const client = clientWith(async () => ({ status: 200, json: async () => envelope }));
    await assert.rejects(client.getBalance(), isSafeError('SIPOUT_RESPONSE_INVALID'));
  }
  const badJson = clientWith(async () => ({ status: 200, json: async () => { throw new Error(`private-body ${apiKey}`); } }));
  await assert.rejects(badJson.getBalance(), isSafeError('SIPOUT_RESPONSE_INVALID'));
  const nestedSecret = clientWith(async () => success({ cnt: '1', list: [{ number: { sip_password: 'private-password' } }] }));
  await assert.rejects(nestedSecret.listPeers(), isSafeError('SIPOUT_RESPONSE_INVALID'));
  const absentCall = clientWith(async () => success({ callid: null }));
  await assert.rejects(absentCall.findCallId({ start_time: 1, phone: 'test', direction: 'in' }), isSafeError('SIPOUT_RESPONSE_INVALID'));
});

test('SipOut times out even when fetch ignores abort, and aborts its transport signal', async () => {
  let transportSignal;
  const client = clientWith(async (_url, options) => {
    transportSignal = options.signal;
    return new Promise(() => {});
  }, { timeoutMs: 15 });
  await assert.rejects(client.getBalance(), isSafeError('SIPOUT_REQUEST_TIMEOUT'));
  assert.equal(transportSignal.aborted, true);
});

test('SipOut timeout includes reading a stalled JSON body', async () => {
  const client = clientWith(async () => ({ status: 200, json: () => new Promise(() => {}) }), { timeoutMs: 15 });
  await assert.rejects(client.getBalance(), isSafeError('SIPOUT_REQUEST_TIMEOUT'));
});

test('SipOut caller abort rejects promptly without exposing the abort reason', async () => {
  const caller = new AbortController();
  let transportSignal;
  const client = clientWith(async (_url, options) => {
    transportSignal = options.signal;
    return new Promise(() => {});
  });
  const pending = client.getBalance({ signal: caller.signal });
  caller.abort(new Error(`private-password ${apiKey}`));
  await assert.rejects(pending, isSafeError('SIPOUT_REQUEST_ABORTED'));
  assert.equal(transportSignal.aborted, true);
  const inert = clientWith(() => { assert.fail('Already aborted calls must not fetch'); });
  await assert.rejects(inert.getBalance({ signal: caller.signal }), isSafeError('SIPOUT_REQUEST_ABORTED'));
});

test('SipOut requests have independent cancellation and remove listeners after success', async () => {
  const caller = new AbortController();
  const signals = [];
  const client = clientWith(async (_url, options) => {
    signals.push(options.signal);
    return success(balance);
  });
  assert.deepEqual(await client.getBalance({ signal: caller.signal }), balance);
  caller.abort('private-body');
  assert.equal(signals[0].aborted, false);
  assert.deepEqual(await client.getBalance(), balance);
  assert.notEqual(signals[0], signals[1]);
});
