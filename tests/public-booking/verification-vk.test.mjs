import test from 'node:test';
import assert from 'node:assert/strict';
import { createVkProvider } from '../../modules/public-booking/verification-vk.mjs';

const state = 'state_123';
const codeVerifier = 'a'.repeat(43);
const config = { enabled: true, clientId: '123', redirectUri: 'https://booking.example/callback' };
const input = { code: 'code', deviceId: 'device', codeVerifier, state };
const response = value => new Response(JSON.stringify(value));
const token = { access_token: 'secret-token', state, user_id: 42, scope: 'phone' };
const info = { user: { user_id: '42', phone: '+7 (999) 123-45-67' } };

test('disabled by default and rejects untrusted configuration', async () => {
  assert.throws(() => createVkProvider().begin({}), /VK_PROVIDER_DISABLED/);
  assert.throws(() => createVkProvider({ ...config, issuer: 'https://evil.example' }), /VK_CONFIG_INVALID/);
  assert.throws(() => createVkProvider({ ...config, redirectUri: 'http://example.com' }), /VK_CONFIG_INVALID/);
});

test('uses VK ID PKCE and server requests, returning account-bound phone', async () => {
  const calls = [];
  const provider = createVkProvider(config, { fetchImpl: async (url, options) => {
    calls.push({ url: new URL(url), options });
    return response(calls.length === 1 ? token : info);
  } });
  const begin = new URL(provider.begin({ state, codeChallenge: 'b'.repeat(43) }).url);
  assert.equal(begin.origin, 'https://id.vk.ru');
  assert.equal(begin.searchParams.get('redirect_uri'), config.redirectUri);
  assert.equal(begin.searchParams.get('code_challenge_method'), 's256');
  assert.equal(begin.searchParams.get('scope'), 'phone');
  assert.deepEqual(await provider.complete(input), { phone: info.user.phone, subject: '42' });
  assert.equal(calls[0].url.pathname, '/oauth2/auth');
  assert.equal(calls[0].url.searchParams.get('code_verifier'), codeVerifier);
  assert.equal(calls[0].options.body.get('code'), 'code');
  assert.equal(calls[1].url.pathname, '/oauth2/user_info');
  assert.equal(calls[1].options.body.get('access_token'), 'secret-token');
  assert.ok(calls.every(call => call.options.redirect === 'error'));
});

test('rejects state, user, scope, masked phone, redirects and large responses without leaking data', async () => {
  for (const [first, second] of [
    [{ ...token, state: 'wrong' }, info],
    [{ ...token, scope: 'email' }, info],
    [token, { user: { ...info.user, user_id: '43' } }],
    [token, { user: { ...info.user, phone: '+7 ***' } }],
    [token, { user: { ...info.user, phone: '' } }],
  ]) {
    let n = 0;
    const provider = createVkProvider(config, { fetchImpl: async () => response(n++ ? second : first) });
    await assert.rejects(provider.complete(input), e => e.message === 'VK_PROVIDER_ERROR');
  }
  for (const fetchImpl of [async () => new Response('', { status: 302 }), async () => new Response('x'.repeat(65537)), async () => { throw new Error('secret-token +79991234567'); }]) {
    await assert.rejects(createVkProvider(config, { fetchImpl }).complete(input), e => e.message === 'VK_PROVIDER_ERROR');
  }
});
