import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import http from 'node:http';
import { handlePhoneVerification } from '../../modules/public-booking/verification-http.mjs';
import { handlePublicBooking } from '../../modules/public-booking/http.mjs';
import { issueSession, verifySession } from '../../modules/public-booking/session.mjs';
import { createPhoneVerification, consumePhoneVerification, cleanupPhoneVerification, widgetSessionHash } from '../../modules/public-booking/verification.mjs';

const dsn = process.env.EPILANIYA_PHONE_TEST_DSN;
const settings = { secret: 'synthetic-phone-verification-secret-123456', required: true,
  vk: { enabled: true, clientId: '123', redirectUri: 'https://crm.test/api/public-phone/vk-callback' },
  telegram: { enabled: true, botUsername: 'test_phone_bot', sharedSecret: 'synthetic-telegram-secret-123456789' },
  sms: { enabled: true, endpoint: 'https://sms.test/send', sharedSecret: 'synthetic-sms-gateway-secret-123456' } };
const config = { networkId: '1', id: 'test-widget', version: '1', machineActorId: '2', phoneVerification: { required: true, methods: ['vk', 'telegram', 'sms'] } };
const session = 'synthetic-session-hash';
const ip = '192.0.2.1';
const requestId = () => randomUUID();
const queryState = start => new URL(start.authorizationUrl).searchParams.get(start.authorizationUrl.includes('t.me/') ? 'start' : 'state');
const hasCode = code => e => e.code === code;

test('phone verification on isolated PostgreSQL', { skip: !dsn }, async t => {
  const url = new URL(dsn);
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.pathname === '/phone_audit' && !url.search && !url.hash, 'test DSN must target loopback phone_audit only');
  const pool = new pg.Pool({ connectionString: dsn, max: 12 });
  const schema = 'phone_test_' + randomBytes(12).toString('hex');
  await pool.query(`CREATE SCHEMA "${schema}"`);
  const db = { async transaction(fn, opts = {}) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL search_path TO "${schema}"`);
      const tx = { query: (...args) => client.query(...args), lock: key => client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]),
        networkId: opts.networkId ?? '1', operationId: opts.operationId ?? '1001' };
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  } };
  let clock = Date.now();
  const deliveries = [];
  const smsProvider = { sendCode: async input => { deliveries.push(input); return { accepted: true, requestId: input.requestId }; } };
  let vkCalls = 0;
  let vkPhone = '+79990000006';
  const vkProvider = { complete: async () => { vkCalls++; return { phone: vkPhone, subject: '42' }; } };
  const service = createPhoneVerification({ settings, now: () => clock, smsProvider, vkProvider });
  const start = (phone, method, id = requestId(), widget = config, sess = session) => service.start(db, widget, sess, { phone, method, requestId: id }, ip);
  const status = (s, widget = config, sess = session) => db.transaction(tx => service.status(tx, widget, sess, s));
  const code = (s, value) => db.transaction(tx => service.code(tx, config, session, { ...s, code: value }));
  try {
    const sql = await readFile(new URL('../../migrations/domain/0004_public_phone_verification.sql', import.meta.url), 'utf8');
    await db.transaction(tx => tx.query(sql));

    await t.test('unknown SMS delivery does not send again for the same request', async () => {
      let calls = 0;
      const unknown = createPhoneVerification({ settings, now: () => clock, smsProvider: { sendCode: async () => { calls++; throw new Error('unknown'); } } });
      const args = { phone: '+79990000001', method: 'sms', requestId: requestId() };
      const a = await unknown.start(db, config, session, args, ip);
      const b = await unknown.start(db, config, session, args, ip);
      assert.equal(calls, 1); assert.equal(a.challengeId, b.challengeId); assert.equal(b.deliveryStatus, 'unconfirmed');
    });

    await t.test('wrong SMS attempts commit, lock out at five and reject correct code', async () => {
      const s = await start('+79990000002', 'sms');
      const correct = deliveries.at(-1).code;
      const wrong = correct === '000000' ? '000001' : '000000';
      for (let i = 0; i < 5; i++) assert.equal((await code(s, wrong)).error.code, 'PHONE_CODE_INVALID');
      const row = await db.transaction(tx => tx.query('SELECT attempts,status FROM epilaniya_public_phone_challenges WHERE id=$1', [s.challengeId]));
      assert.deepEqual(row.rows[0], { attempts: 5, status: 'failed' });
      assert.equal((await code(s, correct)).error.code, 'PHONE_CHALLENGE_EXPIRED');
    });

    await t.test('concurrent cross-widget SMS starts share minute budget', async () => {
      const before = deliveries.length;
      const results = await Promise.all([start('+79990000003', 'sms'), start('+79990000003', 'sms', requestId(), { ...config, id: 'other-widget' })]);
      assert.equal(results.filter(x => x.challengeId).length, 1);
      assert.equal(results.filter(x => x.error?.code === 'PHONE_VERIFICATION_RATE_LIMIT').length, 1);
      assert.equal(deliveries.length - before, 1);
    });

    await t.test('status binds token and session and expires', async () => {
      const s = await start('+79990000004', 'telegram');
      await assert.rejects(status({ ...s, challengeToken: 'x'.repeat(43) }), hasCode('PHONE_CHALLENGE_INVALID'));
      await assert.rejects(status(s, config, 'other-session'), hasCode('PHONE_CHALLENGE_INVALID'));
      await assert.rejects(status(s, { ...config, version: '2' }), hasCode('PHONE_CHALLENGE_INVALID'));
      clock += 600001;
      assert.equal((await status(s)).status, 'expired');
      clock = Date.now();
    });

    await t.test('Telegram trusted contact, wrong number and event replay', async () => {
      const send = event => db.transaction(tx => service.telegram(tx, event, async () => config));
      const s = await start('+79990000005', 'telegram');
      const init = { v: 1, kind: 'start', state: queryState(s), subject: '123', chatId: '123', updateId: '1', sentAt: Math.floor(clock / 1000) };
      assert.equal((await send(init)).action, 'request_contact');
      const contact = { v: 1, kind: 'contact', subject: '123', chatId: '123', phone: '+79990000005', updateId: '2', sentAt: Math.floor(clock / 1000) };
      assert.deepEqual(await send(contact), { ok: true, action: 'verified' });
      assert.deepEqual(await send(contact), { ok: true, action: 'verified' });
      await assert.rejects(send({ ...contact, phone: '+79990000009' }), hasCode('PHONE_EVENT_CONFLICT'));
      assert.equal((await send({ ...contact, updateId: '3' })).action, 'ignored');
      assert.ok((await status(s)).phoneVerification);
      const wrong = await start('+79990000015', 'telegram');
      await send({ ...init, state: queryState(wrong), subject: '124', chatId: '124', updateId: '4' });
      assert.equal((await send({ ...contact, subject: '124', chatId: '124', phone: '+79990000016', updateId: '5' })).action, 'rejected');
      assert.equal((await status(wrong)).status, 'failed');
      const later = await start('+79990000017', 'telegram');
      await send({ ...init, state: queryState(later), subject: '125', chatId: '125', updateId: '6' });
      assert.equal((await send({ ...contact, subject: '125', chatId: '125', phone: '+79990000017', updateId: '7', sentAt: Math.floor(clock / 1000) - 601 })).action, 'ignored');
      assert.equal((await status(later)).status, 'pending');
    });

    await t.test('VK callback is claimed once and requires matching phone', async () => {
      const s = await start('+79990000006', 'vk');
      const state = queryState(s);
      const attempts = await Promise.allSettled([db.transaction(tx => service.vkBegin(tx, state)), db.transaction(tx => service.vkBegin(tx, state))]);
      assert.equal(attempts.filter(x => x.status === 'fulfilled').length, 1);
      const claim = attempts.find(x => x.status === 'fulfilled').value;
      assert.equal(await service.vkComplete(db, claim.row, { code: 'code', deviceId: 'device', state }, config), true);
      assert.equal(vkCalls, 1);
      assert.equal((await status(s)).status, 'verified');
      const replay = await db.transaction(tx => service.vkBegin(tx, state));
      assert.equal(replay.done, true);
      assert.equal(vkCalls, 1);
      const other = await start('+79990000007', 'vk');
      const otherState = queryState(other);
      const otherClaim = await db.transaction(tx => service.vkBegin(tx, otherState));
      assert.equal(await service.vkComplete(db, otherClaim.row, { code: 'code', deviceId: 'device', state: otherState }, config), false);
      assert.equal((await status(other)).status, 'failed');
      vkPhone = '442079460123';
      const international = await start('+442079460123', 'vk');
      const internationalState = queryState(international);
      const claimInternational = await db.transaction(tx => service.vkBegin(tx, internationalState));
      assert.equal(await service.vkComplete(db, claimInternational.row, { code: 'code', deviceId: 'device', state: internationalState }, config), true);
      assert.equal((await status(international)).status, 'verified');
    });

    await t.test('proof rejects wrong context and is atomic, rollback permits retry', async () => {
      const s = await start('+79990000008', 'sms');
      const smsCode = deliveries.at(-1).code;
      const pendingProof = `${s.challengeId}.${'x'.repeat(43)}`;
      const input = proof => ({ customer: { phone: '+79990000008' }, phoneVerification: proof });
      const consume = (widget, data, operationId = '1001') => db.transaction(tx => consumePhoneVerification(tx, widget, data, { sessionHash: session }), { operationId });
      await assert.rejects(consume(config, input(pendingProof)), hasCode('PHONE_VERIFICATION_REQUIRED'));
      const verified = await code(s, smsCode);
      assert.equal(verified.status, 'verified');
      const proof = verified.phoneVerification;
      assert.deepEqual(await code(s, smsCode), verified);
      await assert.rejects(db.transaction(tx => consumePhoneVerification(tx, config, input(proof), { sessionHash: 'other-session' })), hasCode('PHONE_VERIFICATION_REQUIRED'));
      await assert.rejects(db.transaction(tx => consumePhoneVerification(tx, config, input(proof))), hasCode('PHONE_VERIFICATION_REQUIRED'));
      await assert.rejects(consume(config, { ...input(proof), customer: { phone: '+79990000009' } }), hasCode('PHONE_VERIFICATION_REQUIRED'));
      await assert.rejects(consume({ ...config, id: 'other-widget' }, input(proof)), hasCode('PHONE_VERIFICATION_REQUIRED'));
      await assert.rejects(consume({ ...config, version: '2' }, input(proof)), hasCode('PHONE_VERIFICATION_REQUIRED'));
      await assert.rejects(db.transaction(async tx => { await consumePhoneVerification(tx, config, input(proof), { sessionHash: session }); throw new Error('rollback'); }), /rollback/);
      const results = await Promise.allSettled([consume(config, input(proof), '1001'), consume(config, input(proof), '1002')]);
      assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
      assert.equal(results.filter(x => x.status === 'rejected' && x.reason.code === 'PHONE_VERIFICATION_REQUIRED').length, 1);
    });

    await t.test('cleanup respects retention, preserves active proof and bounds each batch', async () => {
      const active = await start('+79990000018', 'sms');
      const proof = (await code(active, deliveries.at(-1).code)).phoneVerification;
      const old = [];
      for (const phone of ['+79990000019', '+79990000020', '+79990000021']) old.push(await start(phone, 'vk'));
      const cleanupAt = Math.floor(Date.now() / 1000) * 1000;
      const stamp = value => new Date(value).toISOString();
      await db.transaction(async tx => {
        await tx.query('DELETE FROM epilaniya_public_phone_budgets');
        await tx.query('DELETE FROM epilaniya_public_phone_events');
        for (const [i, item] of old.entries()) {
          await tx.query('UPDATE epilaniya_public_phone_challenges SET created_at=$2, expires_at=$3 WHERE id=$1',
            [item.challengeId, stamp(cleanupAt - 3 * 3600000), stamp(cleanupAt - 3600000 - (i < 2 ? 1000 : 0))]);
        }
        for (const [name, delta] of [['old1', -2000], ['old2', -1000], ['boundary', 0], ['future', 1000]]) {
          await tx.query('INSERT INTO epilaniya_public_phone_budgets(scope_hash,window_start,attempts,expires_at) VALUES($1,0,1,$2)', [name, stamp(cleanupAt + delta)]);
          await tx.query('INSERT INTO epilaniya_public_phone_events(provider,event_id,event_hash,response,created_at) VALUES($1,$2,$3,$4,$5)',
            ['test', name, 'hash', '{}', stamp(cleanupAt - 7 * 86400000 + delta)]);
        }
        const result = await tx.query('SELECT provider_data FROM epilaniya_public_phone_challenges WHERE id=$1', [old[0].challengeId]);
        assert.ok(result.rows[0].provider_data.codeVerifier);
      });
      assert.deepEqual(await cleanupPhoneVerification(db, { now: cleanupAt, limit: 1 }), { challenges: 1, budgets: 1, events: 1 });
      assert.deepEqual(await cleanupPhoneVerification(db, { now: cleanupAt, limit: 1 }), { challenges: 1, budgets: 1, events: 1 });
      assert.deepEqual(await cleanupPhoneVerification(db, { now: cleanupAt, limit: 1 }), { challenges: 0, budgets: 0, events: 0 });
      await db.transaction(async tx => {
        const rows = await tx.query('SELECT id FROM epilaniya_public_phone_challenges WHERE id=ANY($1)', [old.map(x => x.challengeId)]);
        assert.deepEqual(rows.rows.map(x => x.id), [old[2].challengeId]);
        assert.deepEqual((await tx.query('SELECT scope_hash FROM epilaniya_public_phone_budgets ORDER BY scope_hash')).rows.map(x => x.scope_hash), ['boundary', 'future']);
        assert.deepEqual((await tx.query("SELECT event_id FROM epilaniya_public_phone_events WHERE provider='test' ORDER BY event_id")).rows.map(x => x.event_id), ['boundary', 'future']);
        await consumePhoneVerification(tx, config, { customer: { phone: '+79990000018' }, phoneVerification: proof }, { sessionHash: session });
      });
    });

    await t.test('HTTP SMS verification and booking share the signed widget session', async () => {
      const httpConfig = { ...config, origins: ['https://parent.test'], frameOrigin: 'https://frame.test', testMode: true,
        consents: [{ id: 'test', text: 'Test consent', required: true }] };
      const sessionKey = 'synthetic-widget-session-secret-123456789';
      const sessionToken = issueSession(httpConfig, 'https://parent.test', sessionKey);
      const otherToken = issueSession(httpConfig, 'https://parent.test', sessionKey);
      const verify = (token, cfg, origin) => verifySession(token, cfg, origin, sessionKey);
      const expectedHash = widgetSessionHash(verify(sessionToken, httpConfig, httpConfig.frameOrigin), sessionToken);
      let executes = 0;
      const deps = { db, resolveBinding: () => config, loadConfig: async () => httpConfig, verify };
      const execute = async (cfg, input) => {
        executes++;
        assert.equal(input.phoneSessionHash, expectedHash);
        await db.transaction(tx => consumePhoneVerification(tx, cfg, input, { sessionHash: input.phoneSessionHash }));
        return { status: 200, body: { ok: true, result: { booking: { id: 'synthetic-receipt' } } } };
      };
      const server = http.createServer(async (req, res) => {
        try {
          if (await handlePhoneVerification(req, res, { ...deps, service })) return;
          if (await handlePublicBooking(req, res, { ...deps, execute })) return;
          res.writeHead(404); res.end();
        } catch { res.writeHead(500); res.end(); }
      });
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      const base = `http://127.0.0.1:${server.address().port}/public/booking/test-widget/`;
      const post = async (path, body, token = sessionToken, key = requestId()) => {
        const response = await fetch(base + path, { method: 'POST', headers: { origin: httpConfig.frameOrigin,
          'content-type': 'application/json', 'x-widget-session': token, 'idempotency-key': key }, body: JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
      };
      try {
        const started = await post('verify-start', { phone: '+79990000022', method: 'sms', requestId: requestId() });
        assert.equal(started.status, 200);
        const challenge = { challengeId: started.body.challengeId, challengeToken: started.body.challengeToken };
        const sentCode = deliveries.at(-1).code;
        assert.equal((await post('verify-status', challenge, otherToken)).status, 403);
        const wrongCode = sentCode === '000000' ? '000001' : '000000';
        assert.equal((await post('verify-code', { ...challenge, code: wrongCode })).status, 422);
        const attempts = await db.transaction(tx => tx.query('SELECT attempts FROM epilaniya_public_phone_challenges WHERE id=$1', [challenge.challengeId]));
        assert.equal(attempts.rows[0].attempts, 1);
        const verified = await post('verify-code', { ...challenge, code: sentCode });
        assert.equal(verified.status, 200);
        assert.match(verified.body.phoneVerification, /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
        const booking = { branchId: '10', employeeId: null, serviceIds: ['20'], startsAt: '2030-12-01T10:00:00.000Z',
          customer: { firstName: 'Test', phone: '+79990000022' }, consents: { test: true }, configVersion: '1',
          phoneVerification: verified.body.phoneVerification };
        assert.equal((await post('book', { ...booking, phoneSessionHash: expectedHash })).status, 422);
        assert.equal(executes, 0);
        const booked = await post('book', booking);
        assert.equal(booked.status, 200);
        assert.equal(booked.body.booking.id, 'synthetic-receipt');
        assert.equal((await post('book', booking)).status, 403);
        assert.equal(executes, 2);
      } finally { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
    });

    await t.test('disabled methods fail before SQL or provider', async () => {
      let touched = false;
      for (const method of ['sms', 'vk', 'telegram']) {
        const disabled = createPhoneVerification({ settings: { ...settings, [method]: { enabled: false } }, smsProvider: { sendCode: async () => { touched = true; } } });
        await assert.rejects(disabled.start({ transaction: async () => { touched = true; } }, config, session,
          { phone: '+79990000009', method, requestId: requestId() }, ip), hasCode('VERIFICATION_METHOD_UNAVAILABLE'));
      }
      assert.equal(touched, false);
    });
  } finally {
    await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await pool.end();
  }
});
