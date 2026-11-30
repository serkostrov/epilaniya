import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from '../../modules/domain/server.mjs';
import { configuredConnection } from './fixtures.mjs';

// Real HTTP ingress with an in-memory DB double; no provider request or DB connection.
test('Wazzup HTTP ingress forwards one token, rejects duplicate tokens and keeps errors out of logs', async t => {
  const secret = 'test-only-ingress-secret-32-bytes-minimum';
  const apiRef = 'EPILANIYA_TEST_INGRESS_API_TOKEN';
  const secretRef = 'EPILANIYA_TEST_INGRESS_WEBHOOK_SECRET';
  const before = new Map([apiRef, secretRef].map(key => [key, process.env[key]]));
  process.env[apiRef] = 'test-only-ingress-api-key';
  process.env[secretRef] = secret;
  t.after(() => { for (const [key, value] of before) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const { connection } = configuredConnection();
  connection.provider_id = '900';
  Object.assign(connection.settings_json, {
    external_api_base_url: 'https://api.wazzup24.com', external_channel_id: '8a587536-f1bd-4203-acb0-e898513233c2',
    webhook_verification_mode: 'query_token', endpoints: { 'message.send': '/v3/message' },
    credentials_env: { api_token: apiRef, webhook_secret: secretRef },
  });
  let calls = 0;
  let broken = false;
  const db = { async transaction(fn) {
    calls++;
    if (broken) throw new Error(`https://example.test/api/integrations/webhooks/100?token=${secret}`);
    return fn({
      registry: { modules: {} }, query: async () => ({ rows: [] }),
      get: async (module, id) => {
        if (module === 'integration_connections' && id === '100') return structuredClone(connection);
        if (module === 'providers' && id === '900') return { recordID: '900', network_id: connection.network_id, active: true, adapter_key: 'wazzup' };
        assert.fail('Unexpected database read');
      },
    });
  } };
  const { server } = await createServer({ db, handlers: {}, prepareSchema: async () => {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/integrations/webhooks/100`;
  const post = async (query, body = '{"test":true}', headers = {}) => {
    const result = await fetch(base + query, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
    const text = await result.text();
    assert.ok(!text.includes(secret));
    return { status: result.status, body: JSON.parse(text) };
  };
  for (const query of ['', '?token=', '?token=wrong']) {
    assert.equal((await post(query, undefined, { authorization: `Bearer ${secret}` })).status, 401);
  }
  const snapshot = calls;
  assert.equal((await post(`?token=${secret}&token=${secret}`)).status, 401);
  assert.equal((await post(`?token=${secret}&%74oken=wrong`)).status, 401);
  assert.equal(calls, snapshot); // Duplicates are rejected before connection lookup.
  const accepted = await post(`?token=${encodeURIComponent(secret)}`);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.accepted, true);
  assert.deepEqual(accepted.body.eventIds, []);
  assert.equal((await post('?token=wrong', 'not-json')).status, 401);
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => logs.push(args.join(' '));
  try {
    broken = true;
    const failed = await post(`?token=${secret}`);
    assert.equal(failed.status, 500);
    assert.equal(failed.body.error.code, 'INTERNAL_ERROR');
  } finally { console.error = originalError; }
  assert.equal(logs.length, 1);
  assert.deepEqual(JSON.parse(logs[0]), { event: 'provider_webhook_failed', code: 'INTERNAL_ERROR' });
  assert.ok(!logs.join('').includes(secret));
  assert.ok(!logs.join('').includes('https://'));
});

test('Wazzup nginx ingress bypasses Next and disables request/error URI logging', () => {
  const source = fs.readFileSync(new URL('../../scripts/deploy/regcloud/nginx-https.conf', import.meta.url), 'utf8');
  const block = source.match(/location \^~ \/api\/integrations\/webhooks\/\s*\{([^}]+)\}/)?.[1];
  assert.ok(block, 'Dedicated webhook location is required');
  assert.match(block, /proxy_pass http:\/\/127\.0\.0\.1:18083;/);
  assert.match(block, /access_log off;/);
  assert.match(block, /error_log \/dev\/null crit;/);
  assert.match(block, /client_max_body_size 512k;/);
});
