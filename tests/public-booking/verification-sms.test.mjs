import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createSmsProvider } from '../../modules/public-booking/verification-sms.mjs';

const secret = 'test-secret-12345678901234567890';
const config = { enabled: true, endpoint: 'https://gateway.example/send', sharedSecret: secret };
const input = { phone: '+79991234567', code: '123456', requestId: 'challenge_1', expiresAt: '2030-01-01T00:00:00.000Z' };
const options = fetchImpl => ({ fetchImpl, now: () => 1700000000123 });

test('sends signed JSON and requires matching gateway receipt', async () => {
  let call;
  const provider = createSmsProvider(config, options(async (url, request) => {
    call = { url, request };
    return Response.json({ accepted: true, requestId: input.requestId });
  }));
  assert.deepEqual(await provider.sendCode(input), { accepted: true, requestId: input.requestId });
  assert.equal(call.url, config.endpoint);
  assert.deepEqual(JSON.parse(call.request.body), { v: 1, ...input, purpose: 'public_booking_phone' });
  assert.equal(call.request.method, 'POST');
  assert.equal(call.request.redirect, 'error');
  assert.equal(call.request.headers['idempotency-key'], input.requestId);
  assert.equal(call.request.headers['x-phone-sms-timestamp'], '1700000000');
  assert.equal(call.request.headers['x-phone-sms-signature'], createHmac('sha256', secret).update('1700000000.' + call.request.body).digest('hex'));
});

test('disabled and invalid configuration fail before any request', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; };
  await assert.rejects(createSmsProvider({}, options(fetchImpl)).sendCode(input), e => e.code === 'VERIFICATION_METHOD_UNAVAILABLE' && e.status === 503);
  for (const endpoint of ['http://gateway.example/', 'https://user:pass@gateway.example/', 'https://gateway.example/?x=1', 'https://gateway.example/#x']) {
    assert.throws(() => createSmsProvider({ ...config, endpoint }, options(fetchImpl)), /VERIFICATION_METHOD_UNAVAILABLE/);
  }
  assert.throws(() => createSmsProvider({ ...config, sharedSecret: 'short' }, options(fetchImpl)), /VERIFICATION_METHOD_UNAVAILABLE/);
  assert.equal(calls, 0);
});

test('rejects failures, redirects, oversized or unknown receipts without leaking data', async () => {
  const responses = [
    () => new Response('', { status: 302 }),
    () => new Response('down', { status: 503 }),
    () => new Response('invalid'),
    () => new Response('x'.repeat(65537)),
    () => Response.json({ accepted: true, requestId: 'other' }),
    () => Response.json({ accepted: false, requestId: input.requestId }),
    () => { throw new Error(`${secret} ${input.phone} ${input.code}`); },
  ];
  for (const fetchImpl of responses) {
    await assert.rejects(createSmsProvider(config, options(fetchImpl)).sendCode(input), e => e.code === 'SMS_DELIVERY_UNCONFIRMED' && e.status === 503 && e.message === 'SMS_DELIVERY_UNCONFIRMED');
  }
});
