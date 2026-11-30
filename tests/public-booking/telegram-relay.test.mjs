import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRelay } from '../../services/telegram-phone-relay/relay.mjs';
import { handler } from '../../services/telegram-phone-relay/index.mjs';

const config = { enabled: true, botToken: '123:ABC_def', webhookSecret: 'a'.repeat(32), sharedSecret: 'b'.repeat(32), callbackUrl: 'https://core.example/api/public-phone/telegram' };
const start = { update_id: 4, message: { date: 1700000000, chat: { type: 'private', id: 42 }, from: { id: 42 }, text: '/start ' + 'x'.repeat(32) } };
const response = (action) => new Response(JSON.stringify({ ok: true, action }), { status: 200 });
function setup(fetchImpl = async () => response('ignored'), overrides = {}) {
  const relay = createRelay({ config: { ...config, ...overrides }, fetchImpl, now: () => 1700000000000 });
  return (update = start, headers = { 'X-Telegram-Bot-Api-Secret-Token': config.webhookSecret }) => relay({ method: 'POST', path: '/telegram', headers, body: JSON.stringify(update) });
}

test('rejects forged webhook and disabled or unsafe configuration', async () => {
  let calls = 0; const fetch = async () => { calls++; return response('ignored'); };
  assert.equal((await setup(fetch)(start, { 'x-telegram-bot-api-secret-token': 'wrong' })).statusCode, 403);
  for (const c of [{ enabled: false }, { sharedSecret: 'short' }, { callbackUrl: 'http://core.example/api/public-phone/telegram' }, { callbackUrl: 'https://core.example/other' }]) assert.equal((await setup(fetch, c)()).statusCode, 503);
  assert.equal(calls, 0);
});

test('ignores groups, mismatched or foreign contacts and invalid start state', async () => {
  let calls = 0; const run = setup(async () => { calls++; return response('ignored'); });
  const msg = (changes) => ({ ...start, message: { ...start.message, ...changes } });
  for (const u of [msg({ chat: { type: 'group', id: 42 } }), msg({ chat: { type: 'private', id: 43 } }), msg({ text: undefined, contact: { user_id: 43, phone_number: '+79991234567' } }), msg({ text: '/start short' }), msg({ text: undefined, contact: { user_id: 42, phone_number: 'not a phone' } })]) assert.equal((await run(u)).statusCode, 200);
  assert.equal(calls, 0);
});

test('ignores stale or invalid Telegram message dates for starts and contacts', async () => {
  let calls = 0; const run = setup(async () => { calls++; return response('ignored'); });
  const contact = { user_id: 42, phone_number: '+79991234567' };
  for (const date of [1699999399, 1700000601, undefined, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    for (const payload of [{ text: start.message.text }, { text: undefined, contact }]) {
      assert.equal((await run({ ...start, message: { ...start.message, ...payload, date } })).statusCode, 200);
    }
  }
  assert.equal(calls, 0);
  assert.equal((await run({ ...start, message: { ...start.message, date: 1699999400 } })).statusCode, 200);
  assert.equal(calls, 1);
});

test('signs exact start event and requests only the user contact', async () => {
  const calls = []; const run = setup(async (url, options) => { calls.push({ url, options }); return calls.length === 1 ? response('request_contact') : new Response('{"ok":true}'); });
  assert.equal((await run()).statusCode, 200);
  const [{ options }, telegram] = calls;
  assert.deepEqual(JSON.parse(options.body), { v: 1, kind: 'start', state: 'x'.repeat(32), subject: '42', chatId: '42', updateId: '4', sentAt: 1700000000 });
  assert.equal(options.headers['x-phone-relay-signature'], createHmac('sha256', config.sharedSecret).update(`1700000000.${options.body}`).digest('hex'));
  assert.equal(options.headers['x-phone-relay-timestamp'], '1700000000');
  assert.equal(options.redirect, 'manual'); assert.equal(telegram.options.redirect, 'manual');
  assert.equal(telegram.url, 'https://api.telegram.org/bot123:ABC_def/sendMessage');
  assert.equal(JSON.parse(telegram.options.body).reply_markup.keyboard[0][0].request_contact, true);
});

test('sends own contact, removes keyboard on verification, and propagates failures', async () => {
  const contact = { ...start, message: { ...start.message, text: undefined, contact: { user_id: 42, phone_number: '+79991234567' } } };
  const calls = []; const run = setup(async (url, options) => { calls.push({ url, options }); return calls.length === 1 ? response('verified') : new Response('{"ok":true}'); });
  assert.equal((await run(contact)).statusCode, 200);
  assert.equal(JSON.parse(calls[0].options.body).phone, '+79991234567');
  assert.equal(JSON.parse(calls[0].options.body).sentAt, 1700000000);
  assert.equal(JSON.parse(calls[1].options.body).reply_markup.remove_keyboard, true);
  assert.equal((await setup(async () => new Response('', { status: 302 }))()).statusCode, 503);
  assert.equal((await setup(async () => { throw Error('network'); })()).statusCode, 503);
  let count = 0;
  assert.equal((await setup(async () => ++count === 1 ? response('request_contact') : new Response('', { status: 500 }))()).statusCode, 503);
});

test('times out an unresponsive callback', async () => {
  const run = setup(() => new Promise(() => {}));
  assert.equal((await run()).statusCode, 503);
});

test('serverless accepts base64 body', async () => {
  const original = { ...process.env }; const originalFetch = globalThis.fetch;
  Object.assign(process.env, { TELEGRAM_RELAY_ENABLED: 'true', TELEGRAM_BOT_TOKEN: config.botToken, TELEGRAM_WEBHOOK_SECRET: config.webhookSecret, PHONE_RELAY_SHARED_SECRET: config.sharedSecret, PHONE_CORE_CALLBACK_URL: config.callbackUrl });
  let received; globalThis.fetch = async (_, options) => { received = JSON.parse(options.body); return response('ignored'); };
  try {
    const result = await handler({ httpMethod: 'POST', path: '/telegram', headers: { 'x-telegram-bot-api-secret-token': config.webhookSecret }, body: Buffer.from(JSON.stringify({ ...start, message: { ...start.message, date: Math.floor(Date.now() / 1000) } })).toString('base64'), isBase64Encoded: true });
    assert.equal(result.statusCode, 200); assert.equal(received.kind, 'start');
  } finally { process.env = original; globalThis.fetch = originalFetch; }
});
