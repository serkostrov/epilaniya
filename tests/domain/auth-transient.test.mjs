import assert from 'node:assert/strict';
import test from 'node:test';
import {authenticate} from '../../modules/domain/access/auth.mjs';

test('authentication rejects missing or malformed Bearer headers before native network access', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected fetch'); });
  for (const header of [undefined, '', 'Basic fake', 'Bearer ', 'Bearer fake token']) {
    await assert.rejects(authenticate(header), error => error.status === 401 && error.code === 'UNAUTHENTICATED');
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('native rate limiting and outages stay transient 503 instead of invalidating the session', async t => {
  for (const status of [429, 500, 502, 503, 504]) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({error: 'fake-private-upstream-diagnostic'}, {status}));
    await assert.rejects(authenticate('Bearer fake-test-token'), error => {
      assert.equal(error.status, 503);
      assert.equal(error.code, 'AUTH_TEMPORARILY_UNAVAILABLE');
      assert.ok(!error.message.includes('fake-private'));
      return true;
    });
    assert.equal(fetch.mock.callCount(), 1, 'Authentication does not blindly retry the upstream request');
    fetch.mock.restore();
  }
});

test('native invalid-token responses remain 401 and a malformed subject cannot establish identity', async t => {
  for (const status of [400, 401, 403]) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({error: 'invalid_token'}, {status}));
    await assert.rejects(authenticate('Bearer fake-test-token'), error => error.status === 401 && error.code === 'UNAUTHENTICATED');
    fetch.mock.restore();
  }
  for (const sub of [undefined, '', 'not-an-id', '123/../456']) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({sub}));
    await assert.rejects(authenticate('Bearer fake-test-token'), error => error.status === 401 && error.code === 'UNAUTHENTICATED');
    fetch.mock.restore();
  }
});

test('native validation receives the caller Bearer token and returns a string identity', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(new URL(url).pathname, '/auth/oauth2/userinfo');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fake-test-token');
    assert.ok(init.signal instanceof AbortSignal);
    return Response.json({sub: '8000000000000000001'});
  });
  assert.equal(await authenticate('Bearer fake-test-token'), '8000000000000000001');
  assert.equal(fetch.mock.callCount(), 1);
});
