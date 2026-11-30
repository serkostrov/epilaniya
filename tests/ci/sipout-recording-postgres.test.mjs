import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from '../../modules/domain/server.mjs';
import { Database, encode } from '../../modules/domain/store.mjs';
import { definitions } from '../../modules/domain/config.mjs';
import { migrate } from '../../modules/domain/migrate.mjs';
import { emptyAccess } from '../../modules/domain/access/access-policy.mjs';
import { createAdapterRegistry } from '../../modules/integrations/providers.mjs';
import { createPersistedIntegrationQueue } from '../../modules/integrations/persistence.mjs';
import { createSipOutRecordingWorker } from '../../modules/integrations/sipout-recording.mjs';
import { integrationHandlers } from '../../modules/integrations/workflows.mjs';
import { configuredConnection, incoming } from '../integrations/fixtures.mjs';
import { createSipoutCdrWorker } from '../../modules/integrations/sipout-cdr.mjs';
import { syntheticWav } from '../fixtures/synthetic-wav.mjs';

const dsn = process.env.EPILANIYA_RECORDING_CI_DSN;
const withBrowser = process.env.EPILANIYA_RECORDING_CI_BROWSER === '1';
const frontRequire = createRequire(new URL('../../frontend/package.json', import.meta.url));
const moduleIds = Object.fromEntries(Object.keys(definitions).map((handle, i) => [handle, String(1000 + i)]));
const registry = { namespaceID: '1', modules: Object.fromEntries(Object.entries(moduleIds).map(([handle, moduleID]) => [handle, { moduleID, table: 'compose_record' }])), workflows: { 'WF-17': { workflowID: '121', stepID: '122' } } };
const roles = { worker: ['111'], allowed: ['112'], otherBranch: ['112'], noCalls: ['113'], noNetwork: ['112'] };
const users = { worker: '11', allowed: '12', otherBranch: '13', noCalls: '14', noNetwork: '15' };
const tokens = Object.fromEntries(Object.entries(users).map(([name, sub]) => [name, `fixture.${Buffer.from(JSON.stringify({ sub, roles: roles[name] })).toString('base64url')}.fixture`]));
const workflowSecret = 'ep012-synthetic-bridge';
const getHeaders = name => ({ Authorization: `Bearer ${tokens[name]}` });

const listen = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
};
const stop = async server => { server.close(); server.closeAllConnections(); await once(server, 'close'); };

async function seed(db) {
  await db.pool.query(`
    CREATE TABLE compose_record (
      id bigint PRIMARY KEY, rel_module bigint NOT NULL, rel_namespace bigint NOT NULL, revision integer NOT NULL,
      meta jsonb, owned_by bigint, created_at timestamptz NOT NULL, created_by bigint,
      updated_at timestamptz, updated_by bigint, deleted_at timestamptz, deleted_by bigint, "values" jsonb
    );
    CREATE TABLE users (id bigint PRIMARY KEY, name text, deleted_at timestamptz, suspended_at timestamptz);
    CREATE TABLE roles (id bigint PRIMARY KEY, handle text, name text, meta jsonb, updated_at timestamptz, created_at timestamptz, archived_at timestamptz, deleted_at timestamptz);
    CREATE TABLE role_members (rel_role bigint, rel_resource text);
    CREATE TABLE labels (kind text, rel_resource bigint, name text, value jsonb);
    CREATE TABLE automation_workflows (id bigint PRIMARY KEY, enabled boolean, deleted_at timestamptz);
    INSERT INTO automation_workflows VALUES (121, true);
    INSERT INTO roles (id, handle, name) VALUES (111, 'super-admin', 'Fixture worker'), (112, 'epilaniya-fixture', 'Fixture operator'), (113, 'epilaniya-no-calls', 'No calls');
  `);
  await migrate(db);
  for (const [name, id] of Object.entries(users)) {
    await db.pool.query('INSERT INTO users (id,name) VALUES ($1,$2)', [id, name]);
    await db.pool.query('INSERT INTO role_members VALUES ($1,$2)', [roles[name][0], `corteza::system:user/${id}`]);
  }
  const readable = ['networks', 'branches', 'leads', 'calls', 'clients', 'lifecycle_states', 'channels', 'employees'];
  for (const role of ['112','113']) {
    const access = { ...emptyAccess(), readableModules: role === '112' ? readable : readable.filter(x => x !== 'calls'), allEmployees: true };
    for (const [label, value] of [['epilaniya-namespace', '1'], ['epilaniya-access', JSON.stringify(access)]]) {
      await db.pool.query("INSERT INTO labels VALUES ('role',$1,$2,jsonb_build_object('value',$3::text))", [role, label, value]);
    }
  }
  const add = (handle, id, values) => db.pool.query('INSERT INTO compose_record(id,rel_module,rel_namespace,revision,created_at,"values") VALUES($1,$2,1,1,now(),$3)', [id, moduleIds[handle], encode(handle, { network_id: '10', ...values })]);
  await add('networks', '10', { code: 'TEST_EP012', name: 'Test network', timezone: 'Europe/Moscow', base_currency: 'RUB' });
  await add('networks', '19', { code: 'TEST_OTHER', name: 'Other network', timezone: 'Europe/Moscow' });
  await add('branches', '20', { code: 'TEST_20', name: 'Fixture branch', active: true });
  await add('branches', '21', { code: 'TEST_21', name: 'Other branch', active: true });
  for (const [name, id] of [['allowed', '201'], ['otherBranch', '202'], ['noCalls', '203']]) {
    await add('employees', id, { user_id: users[name], status: 'active', full_name: name });
    await add('employee_branches', String(Number(id)+10), { employee_id: id, branch_id: name === 'otherBranch' ? '21' : '20', active: true, valid_from: '2000-01-01' });
  }
  await add('clients', '30', { full_name: 'Синтетический клиент', active: true });
  await add('client_contacts', '31', { client_id: '30', kind: 'phone', normalized_value: '+15555550123', value: '+15555550123', active: true });
  await add('lifecycle_states', '50', { entity_kind: 'lead', code: 'fixture-stage', name: 'Новая', is_initial: true, is_terminal: false, active: true });
  for (const id of ['40','41']) await add('leads', id, { client_id: '30', branch_id: '20', stage_id: '50' });
  const { connection } = configuredConnection('sipout');
  await add('external_ids', '92', {
    source_system: 'sipout', source_tenant: 'test-account', entity_kind: 'employee',
    external_id: '101', target_module: 'employees', target_record_id: '202',
  });
  await add('providers', '90', { adapter_key: 'sipout', active: true });
  await add('integration_connections', '100', { ...connection, provider_id: '90', branch_ids: ['20'], settings_json: { ...connection.settings_json, business_defaults: { call_branch_id: '20' } } });
  for (const [id, ref] of [['500','fixture-call-1'], ['501','unverified-call']]) {
    const key = `fixture-origin-${id}`;
    await add('integration_events', id, {
      connection_id: '100', direction: 'out', event_kind: 'call.start', dedupe_key: key, state: 'done', attempts: 1, received_at: '2026-11-11T00:00:00Z',
      payload_json: { version: 1, event_id: key, kind: 'call.start', occurred_at: '2026-11-11T00:00:00Z',
        payload: { lead_id: '40', client_id: '30', branch_id: '20', employee_id: '201', phone: '+15555550123', external_account_id: 'test-account' } },
      result_json: { receipt: { status: 'accepted', provider_reference: ref, verified_account_id: 'test-account' } },
    });
  }
}

async function checkBrowser(db, { domain, corteza, callId, leadId, viewer, wrongBranch }) {
  const { chromium } = frontRequire('playwright');
  const { EncryptJWT } = await import(pathToFileURL(frontRequire.resolve('jose')).href);
  await db.pool.query(await readFile(new URL('../../migrations/domain/0002_frontend_sessions.sql', import.meta.url), 'utf8'));
  const key = randomBytes(32);
  const seedSession = async name => {
    const id = randomBytes(32).toString('base64url');
    const payload = await new EncryptJWT({ token: tokens[name] }).setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .setIssuedAt().setIssuer('epilaniya-frontend').setAudience('epilaniya-session-registry-v2').setExpirationTime('20m').encrypt(key);
    await db.pool.query("INSERT INTO public.epilaniya_frontend_sessions VALUES ($1,$2,now()+interval '20 minutes')",
      [createHash('sha256').update(id).digest('hex'), payload]);
    return id;
  };
  const frontend = fileURLToPath(new URL('../../frontend', import.meta.url));
  const next = spawn(process.execPath, [frontRequire.resolve('next/dist/bin/next'), 'start', '-H', '127.0.0.1', '-p', '0'], {
    cwd: frontend,
    env: { ...process.env, CI: 'true', NEXT_TELEMETRY_DISABLED: '1', NEXT_BUILD_DIR: '.next-build',
      DOMAIN_BASE_URL: domain, CORTEZA_BASE_URL: corteza, FRONTEND_SESSION_DATABASE_URL: dsn, FRONTEND_SESSION_SECRET: key.toString('hex') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  next.stdout.on('data', chunk => { output += chunk; });
  next.stderr.on('data', chunk => { output += chunk; });
  let browser, page;
  try {
    const deadline = Date.now() + 60000;
    let base;
    while (!base && next.exitCode === null && Date.now() < deadline) {
      const found = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (found && (await fetch(found + '/login?error=configuration').catch(() => null))?.ok) base = found;
      else await delay(250);
    }
    assert.ok(base, 'Synthetic frontend did not start');
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'ru-RU' });
    const session = async name => page.context().addCookies([{ name: 'epilaniya-session-v2', value: await seedSession(name), url: base, httpOnly: true }]);
    await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    await session(viewer);
    const path = `/api/domain/v1/leads/${leadId}/calls/${callId}/recording?networkId=10`;
    const statuses = [];
    page.on('response', response => { if (new URL(response.url()).pathname === path.split('?')[0]) statuses.push(response.status()); });
    const deal = await page.goto(base + '/leads?leadId=' + leadId, { timeout: 60000 });
    assert.equal(deal?.status(), 200);
    const audio = page.locator('audio[aria-label="Запись звонка"]');
    await audio.waitFor({ state: 'visible', timeout: 60000 });
    assert.equal(await audio.count(), 1);
    assert.equal(await page.getByText('Исходящий звонок · без ответа', { exact: true }).count(), 1);
    assert.equal(await audio.locator('..').getByText('otherBranch', { exact: true }).count(), 1);
    assert.equal(await audio.getAttribute('src'), path);
    assert.equal(statuses.length, 0, 'preload must not download private audio');
    await audio.evaluate(element => element.play());
    await page.waitForFunction(() => document.querySelector('audio').currentTime > 0.15);
    await audio.evaluate(element => { element.currentTime = 30; });
    await page.waitForFunction(() => {
      const audio = document.querySelector('audio');
      return !audio.seeking && audio.currentTime >= 30 && !audio.paused;
    });
    assert.ok(statuses.includes(206), 'Chromium did not receive range audio');
    const probe = (relative, range = 'bytes=8000-8015') => page.request.get(base + relative, { headers: { Range: range } });
    const seek = await probe(path);
    assert.equal(seek.status(), 206);
    assert.match(seek.headers()['content-range'], /^bytes 8000-8015\//);
    assert.equal((await seek.body()).length, 16);
    assert.equal((await probe(path.replace('/' + leadId + '/', leadId === '40' ? '/41/' : '/40/'))).status(), 404);
    await session(wrongBranch);
    assert.equal((await probe(path)).status(), 404);
    await page.context().clearCookies();
    assert.equal((await probe(path)).status(), 401);
    console.log('Chromium: one CRM player; playback, seek, 206 byte range; wrong lead 404, wrong branch 404, no session 401');
  } catch (error) {
    console.error(output.slice(-8000));
    if (page) console.error((await page.locator('body').innerText({ timeout: 3000 }).catch(() => '')).slice(0, 3000));
    throw error;
  } finally {
    await browser?.close();
    if (next.exitCode === null) { next.kill(); await once(next, 'exit'); }
  }
}

test('synthetic SipOut webhook → WF-17 → durable recording → secured deal timeline and audio', { skip: !dsn, timeout: 270000 }, async t => {
  const target = new URL(dsn);
  assert.equal(target.hostname, '127.0.0.1');
  assert.equal(target.pathname, '/ep012_ci');
  const db = new Database({ dsn, registry });
  t.after(() => db.close());
  const temp = await mkdtemp(join(tmpdir(), 'ep012-ci-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const capabilityFile = join(temp, 'capability.json');
  await writeFile(capabilityFile, JSON.stringify({ clientID: '10', clientSecret: 'synthetic-only' }));
  process.env.CORTEZA_CAPABILITY_CLIENT_FILE = capabilityFile;
  process.env.DOMAIN_WORKFLOW_SECRET = workflowSecret;
  const native = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const name = Object.keys(tokens).find(key => req.headers.authorization === `Bearer ${tokens[key]}`);
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/auth/oauth2/userinfo' && name) return res.end(JSON.stringify({ sub: users[name] }));
    if (url.pathname === '/auth/oauth2/token') return res.end(JSON.stringify({ access_token: 'fixture-capability-token', expires_in: 600 }));
    if (url.pathname === '/api/automation/permissions/trace' && req.headers.authorization === 'Bearer fixture-capability-token')
      return res.end(JSON.stringify({ response: [{ resource: 'corteza::automation:workflow/121', operation: 'execute', access: 'allow' }] }));
    res.writeHead(401).end('{}');
  });
  const corteza = await listen(native);
  t.after(() => stop(native));
  process.env.CORTEZA_BASE_URL = corteza;
  await seed(db);
  const { env } = configuredConnection('sipout');
  const adapters = createAdapterRegistry({ env, implementations: { sipout: {
    execute: () => assert.fail('No outgoing call must be placed'),
    reconcile: () => assert.fail('A recording GET does not require reconciliation'),
    verifyWebhook: async ({ rawBody, headers }) => ({
      verified: ['fixture-with-proof','fixture-without-proof'].includes(headers['x-fixture-signature']),
      verified_account_id: headers['x-fixture-signature'] === 'fixture-with-proof' ? 'test-account' : undefined,
      envelope: JSON.parse(rawBody),
    }),
  } } });
  const { server } = await createServer({ db, handlers: integrationHandlers, integrationAdapters: adapters });
  const domain = await listen(server);
  t.after(() => stop(server));
  const request = (path, user, extra) => fetch(domain + path, { ...extra, headers: { ...getHeaders(user), ...extra?.headers } });
  const send = async (eventId, { externalId = 'fixture-call-1', direction = 'out', proof = true } = {}) => {
    const response = await fetch(domain + '/api/integrations/webhooks/100', { method: 'POST',
      headers: { 'x-fixture-signature': proof ? 'fixture-with-proof' : 'fixture-without-proof' },
      body: JSON.stringify(incoming({ event_id: eventId, kind: 'call.updated', payload: {
        external_call_id: externalId, external_account_id: 'test-account', direction, phone_raw: '+15555550123',
        started_at: '2026-11-11T00:00:00Z', duration_seconds: 45, state: 'completed',
      } })),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const apply = async (eventId, attempt) => {
    const response = await fetch(domain + '/internal/workflows/WF-17', { method: 'POST',
      headers: { Authorization: `Bearer ${workflowSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ actorId: users.worker, request: { networkId: '10', eventId }, operationKey: `ep012-fixture:${eventId}:${attempt}` }),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    return body.result;
  };
  const first = await send('event-completed');
  const result = await apply(first.eventId, 1);
  assert.equal(result.call.lead_id, '40', JSON.stringify(result));
  const callId = result.call.recordID;
  const sameEvent = await send('event-completed');
  assert.equal(sameEvent.eventId, first.eventId);
  assert.equal(sameEvent.duplicate, true);
  assert.equal((await apply(first.eventId, 2)).duplicate, true);
  assert.equal((await apply((await send('event-completed-repeat')).eventId, 1)).call.recordID, callId);
  const ambiguous = await apply((await send('event-ambiguous', { externalId: 'ambiguous-call', direction: 'in' })).eventId, 1);
  assert.equal(ambiguous.call.client_id, '30');
  assert.equal(ambiguous.call.lead_id, undefined);
  const unverified = await apply((await send('event-no-proof', { externalId: 'unverified-call', proof: false })).eventId, 1);
  assert.equal(unverified.call.lead_id, undefined);
  const existing = () => db.transaction(tx => tx.list('integration_events', { where: { event_kind: 'call.recording.fetch' } }), { networkId: '10' });
  const [job, ...extraJobs] = await existing();
  assert.ok(job);
  assert.equal(extraJobs.length, 0);
  assert.ok(Date.parse(job.next_attempt_at) - Date.parse(job.received_at) >= 600000);
  const timeline = '/v1/leads/40/timeline?networkId=10';
  const callEvent = async () => {
    const reply = await request(timeline, 'allowed');
    const data = await reply.json();
    assert.equal(reply.status, 200, JSON.stringify(data));
    const calls = data.events.filter(e => e.kind === 'calls');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].data.recordID, callId);
    assert.doesNotMatch(JSON.stringify(data), /lk\.sipout\.net|fixture-call-1|recording_file/);
    return calls[0].data;
  };
  assert.equal((await callEvent()).has_recording, undefined);
  let now = Date.parse(job.next_attempt_at), requests = 0;
  const queue = () => createPersistedIntegrationQueue({ database: db, adapters, actorId: users.worker, networkId: '10', now: () => new Date(now), leaseMs: 30000 });
  const wav = syntheticWav(45);
  const worker = fetchImpl => createSipOutRecordingWorker({ database: db, actorId: users.worker, networkId: '10', fetchImpl });
  const attempt = (q, recording) => q.runOutboxOnce({ workerId: 'ep012-ci', recording });
  const fetchImpl = async url => {
    assert.equal(url, 'https://lk.sipout.net/rec_file/fixture-call-1/');
    return ++requests === 1 ? new Response(null, { status: 404 }) : new Response(wav, { headers: { 'content-type': 'audio/x-wav' } });
  };
  const pending = await attempt(queue(), worker(fetchImpl));
  assert.equal(pending.event.state, 'retry');
  assert.equal(pending.event.error_code, 'SIPOUT_RECORDING_NOT_READY');
  assert.equal((await callEvent()).has_recording, undefined);
  now = Date.parse(pending.event.next_attempt_at);

  // Lose the old worker mid-download. Its persisted lease expires and the new
  // queue instance succeeds. A late response from the old lease cannot write.
  let downloaded, started;
  const waitForDownload = new Promise(resolve => { started = resolve; });
  const hanging = attempt(queue(), worker(() => { started(); return new Promise(resolve => { downloaded = resolve; }); }));
  await waitForDownload;
  assert.equal((await existing())[0].state, 'claimed');
  now += 31000;
  const finished = await attempt(queue(), worker(fetchImpl));
  assert.equal(finished.event.state, 'done');
  downloaded(new Response(syntheticWav(3), { headers: { 'content-type': 'audio/wav' } }));
  assert.equal((await hanging).stale, true);
  assert.equal((await existing()).length, 1);
  assert.equal((await existing())[0].attempts, '3');
  assert.equal((await db.pool.query('SELECT count(*)::int FROM epilaniya_call_recordings')).rows[0].count, 1);
  assert.equal((await callEvent()).has_recording, true);
  assert.equal((await apply((await send('event-after-done')).eventId, 1)).call.recordID, callId);
  assert.equal((await existing()).length, 1);

  const media = `/v1/leads/40/calls/${callId}/recording?networkId=10`;
  const body = await request(media, 'allowed');
  assert.equal(body.status, 200);
  assert.equal(body.headers.get('content-type'), 'audio/wav');
  assert.equal(body.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await body.arrayBuffer()), wav);
  const partial = await request(media, 'allowed', { headers: { Range: 'bytes=0-11' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), `bytes 0-11/${wav.length}`);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), wav.subarray(0, 12));
  const invalid = await request(media, 'allowed', { headers: { Range: 'bytes=99999999-' } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), `bytes */${wav.length}`);
  for (const [path, user, status] of [
    [media, 'otherBranch', 404], [media, 'noCalls', 403], [media, 'noNetwork', 403],
    [media.replace('/40/', '/41/'), 'allowed', 404], [media, 'anonymous', 401],
  ]) {
    const denied = await request(path, user, { headers: { Range: 'bytes=0-11' } });
    assert.equal(denied.status, status);
    assert.equal(denied.headers.has('content-range'), false);
  }
  console.log('PostgreSQL: authenticated inbox, exact deal, delayed WAV, duplicate deliveries, reclaimed lease, one recording, scoped full/range reads');
  // Actual browser-extension calls enter through the authenticated cabinet
  // journal. They have no synthetic outgoing-call receipt or webhook adapter.
  await db.pool.query("UPDATE compose_record SET created_at='2026-11-10T00:00:00Z' WHERE id=40");
  await db.pool.query("UPDATE compose_record SET created_at='2026-11-11T00:00:30Z' WHERE id=41");
  // A deal may have no branch. Call visibility still requires its branch.
  await db.pool.query(`UPDATE compose_record SET "values"="values"-'branch_id' WHERE id=41`);
  const source = {
    networkId: '10', connectionId: '100', accountId: 'test-account',
    apiKeyEnv: 'EPILANIYA_SIPOUT_API_TOKEN',
    apiKeySha256: createHash('sha256').update(env.EPILANIYA_SIPOUT_API_TOKEN).digest('hex'),
    cutoverAt: '2026-11-11T00:00:00.000Z', timeZone: 'Europe/Moscow',
  };
  let sourceClock = Date.parse('2026-11-11T00:05:00Z'), sourceRequests = 0;
  const raw = {
    callid: 'extension-call-1', ts: Date.parse('2026-11-11T00:01:00Z') / 1000,
    duration: 45, answer: true, direction: 'out', called: '+15555550123', caller: '101',
  };
  let journal = [raw, { ...raw, callid: 'unmapped-cdr', direction: 'unsupported' }];
  const sourceWorker = fetchImpl => createSipoutCdrWorker({
    database: db, actorId: users.worker, networkId: '10', adapters, env,
    sources: () => [source], now: () => sourceClock, fetchImpl,
  });
  const cabinetFetch = async url => {
    const target = new URL(url);
    assert.equal(target.origin + target.pathname, 'https://lk.sipout.net/userapi/');
    assert.equal(target.searchParams.get('method'), 'call_stat');
    assert.equal(target.searchParams.get('key'), env.EPILANIYA_SIPOUT_API_TOKEN);
    sourceRequests++;
    return new Response(JSON.stringify({ result: 'ok', data: { list: journal } }));
  };
  const failedSource = await sourceWorker(async () => new Response(null, { status: 503 })).runOnce();
  assert.equal(failedSource[0].errorCode, 'SIPOUT_HTTP_ERROR');
  assert.equal((await db.pool.query('SELECT cursor_at FROM epilaniya_sipout_cdr_cursors')).rows[0].cursor_at.toISOString(), source.cutoverAt);
  sourceClock += 61000;
  const received = await sourceWorker(cabinetFetch).runOnce();
  assert.equal(received[0].accepted, 1);
  assert.equal(received[0].unmapped, 1);
  assert.equal((await db.pool.query('SELECT unmapped_count FROM epilaniya_sipout_cdr_cursors')).rows[0].unmapped_count, 1);
  assert.equal(sourceRequests, 1);
  const cdrEvents = () => db.transaction(async tx => (await tx.list('integration_events', { where: { direction: 'in' } }))
    .filter(event => event.result_json?.queue?.verified_source === 'sipout_cdr_v1'), { networkId: '10' });
  const [cdrEvent] = await cdrEvents();
  assert.equal(cdrEvent.result_json.queue.verified_account_id, 'test-account');
  const polledCall = await apply(cdrEvent.recordID, 1);
  assert.equal(polledCall.call.lead_id, '41', JSON.stringify(polledCall));
  const extensionCallId = polledCall.call.recordID;
  const extensionJob = (await existing()).find(event => event.payload_json.payload.call_id === extensionCallId);
  assert.ok(extensionJob);
  now = Date.parse(extensionJob.next_attempt_at);
  assert.equal((await attempt(queue(), worker(async () => new Response(wav, { headers: { 'content-type': 'audio/wav' } })))).event.state, 'done');
  // A repeated source read and a new queue instance preserve the same link.
  sourceClock += 61000;
  await sourceWorker(cabinetFetch).runOnce();
  assert.equal((await cdrEvents()).length, 1);
  assert.equal((await apply(cdrEvent.recordID, 2)).result.call.lead_id, '41');
  assert.equal((await db.pool.query('SELECT count(*)::int FROM epilaniya_call_recordings')).rows[0].count, 2);
  const extensionTimeline = await (await request('/v1/leads/41/timeline?networkId=10', 'allowed')).json();
  assert.equal(extensionTimeline.events.filter(event => event.kind === 'calls' && event.data.has_recording).length, 1);

  // A stale cabinet response cannot advance the cursor or enqueue calls.
  sourceClock += 61000;
  let releaseCdr, enteredCdr;
  const insideCdr = new Promise(resolve => { enteredCdr = resolve; });
  const oldSource = sourceWorker(() => { enteredCdr(); return new Promise(resolve => { releaseCdr = resolve; }); }).runOnce();
  await insideCdr;
  sourceClock += 61000;
  assert.equal((await sourceWorker(cabinetFetch).runOnce())[0].accepted, 0);
  releaseCdr(new Response(JSON.stringify({ result: 'ok', data: { list: [{ ...raw, callid: 'stale-source-call' }] } })));
  assert.equal((await oldSource)[0].stale, true);
  assert.equal((await cdrEvents()).length, 1);
  assert.equal((await sourceWorker(cabinetFetch).runOnce())[0].polled, false);
  // A revised CDR does not move a call to a newer deal. Ambiguous or
  // hidden phone ownership records the call without exposing an audio player.
  await db.pool.query(`INSERT INTO compose_record(id,rel_module,rel_namespace,revision,created_at,"values")
    SELECT 42,rel_module,rel_namespace,revision,'2026-11-11T00:00:45Z',"values" FROM compose_record WHERE id=41`);
  const sharedPhone = '+15555550199';
  for (const [id, client] of [['61','30'], ['62','63']]) {
    await db.pool.query('INSERT INTO compose_record(id,rel_module,rel_namespace,revision,created_at,"values") VALUES($1,$2,1,1,now(),$3)',
      [id, moduleIds.client_contacts, encode('client_contacts', { network_id: '10', client_id: client, kind: 'phone', normalized_value: sharedPhone, value: sharedPhone, active: true })]);
  }
  journal = [
    { ...raw, duration: 46 },
    { ...raw, callid: 'shared-phone-cdr', called: sharedPhone },
    { ...raw, callid: 'hidden-phone-cdr', direction: 'in', caller: 'hidden' },
  ];
  sourceClock += 61000;
  assert.equal((await sourceWorker(cabinetFetch).runOnce())[0].accepted, 3);
  for (const event of (await cdrEvents()).filter(item => item.recordID !== cdrEvent.recordID)) {
    const replay = await apply(event.recordID, 1);
    if (event.payload_json.payload.external_call_id === raw.callid) {
      assert.equal(replay.call.recordID, extensionCallId);
      assert.equal(replay.call.lead_id, '41');
    } else {
      assert.equal(replay.call.lead_id, undefined);
      assert.equal(replay.requiresAttention, true);
    }
  }
  assert.equal((await existing()).length, 2);
  const wrongKey = createSipoutCdrWorker({
    database: db, actorId: users.worker, networkId: '10', adapters,
    env: { ...env, EPILANIYA_SIPOUT_API_TOKEN: 'different-key' },
    sources: () => [source], now: () => sourceClock, fetchImpl: () => assert.fail('changed key made a request'),
  });
  assert.equal((await wrongKey.runOnce())[0].errorCode, 'SIPOUT_CDR_CREDENTIAL_CHANGED');
  console.log('SipOut CDR: server journal → native WF-17 → latest open deal → one stored WAV; repeated polls, restart, stale lease and credential guard');
  // Switch the fixture to an account shared by the whole network.
  await db.transaction(async tx => {
    const connection = await tx.get('integration_connections', '100');
    await tx.update('integration_connections', '100', {
      branch_ids: [], settings_json: { ...connection.settings_json, business_defaults: {} },
    });
  }, { networkId: '10' });
  await db.pool.query(`INSERT INTO compose_record(id,rel_module,rel_namespace,revision,created_at,"values")
    SELECT 43,rel_module,rel_namespace,revision,'2026-11-11T00:00:55Z',
    "values" || '{"branch_id":["21"]}'::jsonb FROM compose_record WHERE id=42`);
  journal = [
    { ...raw, callid: 'network-outbound' },
    { ...raw, callid: 'network-unassigned', ts: raw.ts - 10 },
    { ...raw, callid: 'network-unanswered', answer: false },
    { ...raw, callid: 'network-unclassified', answer: false, direction: 'in' },
  ];
  sourceClock += 61000;
  assert.equal((await sourceWorker(cabinetFetch).runOnce())[0].accepted, 3);
  const networkCalls = new Map();
  for (const event of (await cdrEvents()).filter(item => item.result_json.queue.verified_branch_id === undefined)) {
    networkCalls.set(event.payload_json.payload.external_call_id, (await apply(event.recordID, 1)).call);
  }
  const assigned = networkCalls.get('network-outbound');
  const unassigned = networkCalls.get('network-unassigned');
  const unanswered = networkCalls.get('network-unanswered');
  assert.equal(assigned.lead_id, '43');
  assert.equal(assigned.branch_id, '21');
  assert.equal(assigned.employee_id, '202');
  assert.equal(unassigned.lead_id, '42');
  assert.equal(unassigned.branch_id, undefined);
  assert.equal(unanswered.lead_id, '43');
  assert.equal(unanswered.provider_result, 'unanswered');
  assert.equal(networkCalls.has('network-unclassified'), false);
  const jobs = (await existing()).filter(job => job.state === 'pending');
  assert.deepEqual(jobs.map(job => job.payload_json.payload.call_id).sort(), [assigned.recordID, unassigned.recordID].sort());
  now = Math.max(...jobs.map(job => Date.parse(job.next_attempt_at)));
  for (const job of jobs) {
    const finished = await attempt(queue(), worker(async () => new Response(wav, { headers: { 'content-type': 'audio/wav' } })));
    assert.equal(finished.event.state, 'done', job.recordID);
  }
  for (const [call, user] of [[assigned, 'otherBranch'], [unassigned, 'worker']]) {
    const route = `/v1/leads/${call.lead_id}`;
    const timeline = await (await request(route + '/timeline?networkId=10', user)).json();
    const callData = timeline.events.find(event => event.data.recordID === call.recordID)?.data;
    assert.equal(callData?.has_recording, true);
    assert.equal(callData?.employee_name, 'otherBranch');
    const audio = route + `/calls/${call.recordID}/recording?networkId=10`;
    assert.equal((await request(audio, user, {headers: {range: 'bytes=0-7'}})).status, 206);
    assert.ok([403, 404].includes((await request(audio, 'allowed')).status));
  }
  await db.pool.query(`UPDATE compose_record SET "values"="values" || '{"branch_id":["21"]}'::jsonb WHERE id=42`);
  const assignedLater = await (await request('/v1/leads/42/timeline?networkId=10', 'worker')).json();
  assert.equal(assignedLater.events.find(event => event.data.recordID === unassigned.recordID)?.data.has_recording, true);
  assert.equal((await request(`/v1/leads/42/calls/${unassigned.recordID}/recording?networkId=10`, 'worker')).status, 200);
  if (withBrowser) await checkBrowser(db, {
    domain, corteza, callId: assigned.recordID, leadId: '43', viewer: 'otherBranch', wrongBranch: 'allowed',
  });

});
