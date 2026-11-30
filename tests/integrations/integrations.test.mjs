import test from 'node:test';
import assert from 'node:assert/strict';
import { CONNECTION_TEMPLATES, IntegrationError, createAdapterRegistry, createIntegrationQueue, validateEnvelope, validateConnection } from '../../modules/integrations/index.mjs';
import { MemoryStore, configuredConnection, incoming, outgoing, testRuntime } from './fixtures.mjs';

test('all shipped providers remain disabled without implementations or network calls', async () => {
  const registry = createAdapterRegistry();
  assert.equal(registry.list().length, 4);
  for (const [key, template] of Object.entries(CONNECTION_TEMPLATES)) {
    const adapter = registry.get(key);
    assert.equal(template.enabled, false);
    assert.equal(template.settings_json.external_api_base_url, '');
    assert.equal(adapter.status(template).code, 'INTEGRATION_NOT_CONFIGURED');
    await assert.rejects(adapter.execute(template, outgoing()), { code: 'INTEGRATION_NOT_CONFIGURED' });
    await assert.rejects(adapter.verifyWebhook(template, { rawBody: Buffer.from('{}') }), { code: 'INTEGRATION_NOT_CONFIGURED' });
  }
});

test('turning enabled on and adding addresses/credentials does not implement a provider', () => {
  const { connection, env } = configuredConnection();
  const status = validateConnection(connection, { env });
  assert.equal(status.configured, false);
  assert.deepEqual(status.missing, ['provider_adapter_implementation']);
  assert.equal(JSON.stringify(status).includes('fixture-secret-never-persist'), false);
});

test('invalid config and secret references cannot escape into connection status', () => {
  assert.throws(() => validateConnection({ adapter_key: 'wazzup', settings_json: 'null' }), { code: 'INVALID_INTEGRATION_CONFIG' });
  const { connection } = configuredConnection();
  connection.settings_json.credentials_env.api_token = 'accidentally-pasted-secret';
  assert.equal(JSON.stringify(validateConnection(connection)).includes('accidentally-pasted-secret'), false);
});

test('normalized schemas reject raw secrets, wrong direction, fractional money and empty messages', () => {
  assert.throws(() => validateEnvelope(outgoing({ payload: { ...outgoing().payload, api_token: 'never-store' } }), 'out'), { code: 'INVALID_INTEGRATION_PAYLOAD' });
  assert.throws(() => validateEnvelope(incoming(), 'out'), { code: 'INVALID_INTEGRATION_DIRECTION' });
  assert.throws(() => validateEnvelope(outgoing({ kind: 'payment.create', payload: { payment_intent_id: '5', purpose: 'new_sale', sale_id: '1', client_id: '2', amount_minor: 10.5, currency: 'RUB' } }), 'out'), { code: 'INVALID_INTEGRATION_PAYLOAD' });
  assert.throws(() => validateEnvelope(outgoing({ payload: { ...outgoing().payload, text: '  ' } })), { code: 'INVALID_INTEGRATION_PAYLOAD' });
  assert.throws(() => validateEnvelope(outgoing({ occurred_at: '2026-09-11T03:00:00+03:00' })), { code: 'INVALID_INTEGRATION_PAYLOAD' });
  assert.throws(() => validateEnvelope(outgoing({ occurred_at: '2026-02-30T00:00:00Z' })), { code: 'INVALID_INTEGRATION_PAYLOAD' });
});

test('outbox inserts in the domain transaction and rolls back with the domain fact', async () => {
  const runtime = testRuntime();
  await assert.rejects(runtime.store.transaction(async tx => {
    await tx.addEffect({ sale_id: '1' });
    await runtime.queue.enqueueOutbox(tx, runtime.input());
    throw new Error('domain validation rejected');
  }));
  assert.equal(runtime.store.events.size, 0);
  assert.equal(runtime.store.effects.length, 0);
});

test('dedupe is scoped by connection/direction and detects changed operation data', async () => {
  const runtime = testRuntime();
  const [first, repeated] = await Promise.all([runtime.enqueue(), runtime.enqueue()]);
  assert.equal(first.duplicate, false);
  assert.equal(repeated.duplicate, true);
  assert.equal(first.event.id, repeated.event.id);
  await assert.rejects(runtime.enqueue(outgoing({ payload: { ...outgoing().payload, text: 'Другое сообщение' } })), { code: 'INTEGRATION_DEDUPE_CONFLICT' });
  assert.equal(runtime.store.events.size, 1);
});

test('two outbox workers claim once and do not upgrade accepted into delivery', async () => {
  const runtime = testRuntime();
  await runtime.enqueue();
  const results = await Promise.all([runtime.run('worker-1'), runtime.run('worker-2')]);
  assert.equal(results.filter(result => result.claimed).length, 1);
  assert.equal(runtime.calls.length, 1);
  const row = [...runtime.store.events.values()][0];
  assert.equal(row.state, 'done');
  assert.deepEqual(row.result_json.receipt, { status: 'accepted', provider_reference: 'provider-ref-1' });
  assert.equal(JSON.stringify(row).includes('fixture-secret-never-persist'), false);
  assert.equal(row.result_json.receipt.delivered, undefined);
});

test('disabled connection fails explicitly with zero dispatch calls', async () => {
  const runtime = testRuntime();
  runtime.connection.enabled = false;
  await runtime.enqueue();
  const result = await runtime.run('worker-1');
  assert.equal(result.event.state, 'failed');
  assert.equal(result.event.error_code, 'INTEGRATION_NOT_CONFIGURED');
  assert.equal(runtime.calls.length, 0);
});

test('connection from another network never receives a dispatch', async () => {
  const runtime = testRuntime();
  await runtime.enqueue();
  runtime.connection.network_id = 'other-network';
  const result = await runtime.run('worker-1');
  assert.equal(result.event.error_code, 'INTEGRATION_SCOPE_MISMATCH');
  assert.equal(runtime.calls.length, 0);
});

test('known no-effect temporary rejection retries with the same key and a bounded schedule', async () => {
  const keys = [];
  const runtime = testRuntime({ policy: { maxAttempts: 2 }, implementation: { execute: async ({ operationKey }) => { keys.push(operationKey); throw new IntegrationError('PROVIDER_RATE_LIMIT', 'No effect confirmed', { retryable: true, effect: 'none' }); } } });
  await runtime.enqueue();
  const first = await runtime.run('worker');
  assert.equal(first.event.state, 'retry');
  assert.equal(first.event.next_attempt_at, '2026-09-11T00:00:00.100Z');
  assert.deepEqual(await runtime.run('worker'), { claimed: false });
  runtime.advance(100);
  const second = await runtime.run('worker');
  assert.equal(second.event.state, 'failed');
  assert.equal(second.event.attempts, 2);
  assert.deepEqual(keys, ['operation-1', 'operation-1']);
});

test('unclassified network errors become unknown effects and raw error text is not persisted', async () => {
  const runtime = testRuntime({ implementation: { execute: async () => { throw new Error('network failure with token=private-secret'); } } });
  await runtime.enqueue();
  const result = await runtime.run('worker');
  assert.equal(result.event.state, 'unknown_effect');
  assert.equal(result.event.error_code, 'EXTERNAL_EFFECT_UNKNOWN');
  assert.equal(JSON.stringify(result.event).includes('private-secret'), false);
  runtime.advance(5000);
  assert.deepEqual(await runtime.run('worker'), { claimed: false });
});

test('timeouts abort the adapter and require reconciliation', async () => {
  let aborted = false;
  const runtime = testRuntime({ leaseMs: 150, implementation: { execute: async ({ signal }) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); }) } });
  await runtime.enqueue();
  const result = await runtime.run('worker');
  assert.equal(result.event.state, 'unknown_effect');
  assert.equal(result.event.error_code, 'EXTERNAL_TIMEOUT');
  assert.equal(aborted, true);
});

test('late worker cannot overwrite a reclaimed lease after restart', async () => {
  let release;
  let entered;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  const runtime = testRuntime({ implementation: { execute: async () => { entered(); return new Promise(resolve => { release = resolve; }); } } });
  await runtime.enqueue();
  const running = runtime.run('old-worker');
  await enteredPromise;
  runtime.advance(501);
  assert.deepEqual(await runtime.run('new-worker'), { claimed: false });
  assert.equal([...runtime.store.events.values()][0].state, 'unknown_effect');
  release({ status: 'accepted', provider_reference: 'late-ref' });
  const late = await running;
  assert.equal(late.stale, true);
  assert.equal([...runtime.store.events.values()][0].state, 'unknown_effect');
});

test('invalid provider delivery receipt never produces false success', async () => {
  const runtime = testRuntime({ implementation: { execute: async () => ({ status: 'delivered', provider_reference: 'provider-ref' }) } });
  await runtime.enqueue();
  const result = await runtime.run('worker');
  assert.equal(result.event.state, 'unknown_effect');
  assert.equal(result.event.error_code, 'INVALID_PROVIDER_RECEIPT');
});

test('receipt commit failure rolls back local side effects and never resends blindly', async () => {
  const runtime = testRuntime();
  await runtime.enqueue();
  const result = await runtime.queue.runOutboxOnce({ workerId: 'worker', getConnection: async () => runtime.connection, onReceipt: async tx => { await tx.addEffect('must-rollback'); throw new Error('commit failed'); } });
  assert.equal(result.event.state, 'unknown_effect');
  assert.equal(result.event.error_code, 'EXTERNAL_RECEIPT_COMMIT_FAILED');
  assert.deepEqual(runtime.store.effects, []);
  assert.equal(runtime.calls.length, 1);
  assert.deepEqual(await runtime.run('worker-again'), { claimed: false });
});

test('invalid webhook authentication and account mismatch never enter the inbox', async () => {
  const runtime = testRuntime();
  await assert.rejects(runtime.receive(incoming(), 'bad'), { code: 'INVALID_WEBHOOK_AUTHENTICATION' });
  assert.equal(runtime.store.events.size, 0);
  const payments = testRuntime({ key: 'yookassa' });
  await assert.rejects(payments.receive(incoming({ kind: 'payment.status', payload: { provider_payment_id: 'p1', state: 'succeeded', amount_minor: 100, currency: 'RUB', external_account_id: 'wrong-account' } })), { code: 'WEBHOOK_ACCOUNT_MISMATCH' });
  assert.equal(payments.store.events.size, 0);
});

test('inbox duplicate webhook is persisted once and transactional effect runs once', async () => {
  const runtime = testRuntime();
  const a = await runtime.receive();
  const b = await runtime.receive();
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  const handle = async (tx, envelope) => tx.addEffect({ provider_id: envelope.payload.provider_message_id, state: envelope.payload.state });
  await Promise.all([runtime.queue.runInboxOnce({ workerId: 'a', handle }), runtime.queue.runInboxOnce({ workerId: 'b', handle })]);
  assert.deepEqual(runtime.store.effects, [{ provider_id: 'message-1', state: 'delivered' }]);
  assert.equal([...runtime.store.events.values()][0].state, 'done');
});

test('inbox handler rollback keeps no partial effects, retry completes atomically', async () => {
  const runtime = testRuntime();
  await runtime.receive();
  const failed = await runtime.queue.runInboxOnce({ workerId: 'a', handle: async tx => { await tx.addEffect('partial'); throw new Error('database failure'); } });
  assert.equal(failed.event.state, 'retry');
  assert.equal(runtime.store.effects.length, 0);
  runtime.advance(100);
  const completed = await runtime.queue.runInboxOnce({ workerId: 'b', handle: tx => tx.addEffect('committed') });
  assert.equal(completed.event.state, 'done');
  assert.deepEqual(runtime.store.effects, ['committed']);
});

test('new queue instance recovers persisted inbox lease but holds uncertain outbox', async () => {
  const runtime = testRuntime();
  const inbound = await runtime.receive();
  const outbound = await runtime.enqueue();
  for (const event of [inbound.event, outbound.event]) await runtime.store.transaction(tx => tx.updateEvent(event.id, { state: 'claimed', attempts: 1, lease_until: '2026-09-10T23:59:59Z', result_json: { ...event.result_json, queue: { ...event.result_json.queue, lease_token: 'dead-worker', phase: 'execute' } } }));
  const restarted = createIntegrationQueue({ store: runtime.store, adapters: runtime.adapters, now: () => new Date('2026-09-11T00:00:00Z') });
  const completed = await restarted.runInboxOnce({ workerId: 'restarted', handle: tx => tx.addEffect('recovered') });
  assert.equal(completed.event.state, 'done');
  await restarted.runOutboxOnce({ workerId: 'restarted', getConnection: async () => runtime.connection });
  assert.equal(runtime.store.events.get(outbound.event.id).state, 'unknown_effect');
  assert.equal(runtime.calls.length, 0);
});

test('unknown effect can only retry after not-applied evidence, or finish after provider evidence', async () => {
  const runtime = testRuntime({ implementation: { execute: async () => { throw new Error('unknown'); } } });
  const { event } = await runtime.enqueue();
  await runtime.run('worker');
  const invalid = await runtime.queue.reconcile(event.id, { workerId: 'checker', resolve: async () => ({ outcome: 'not_applied' }) });
  assert.equal(invalid.event.state, 'unknown_effect');
  assert.equal(invalid.event.error_code, 'INVALID_RECONCILIATION');
  const retry = await runtime.queue.reconcile(event.id, { workerId: 'checker', resolve: async () => ({ outcome: 'not_applied', evidence: { source: 'provider lookup by operation key', checked_at: runtime.now() } }) });
  assert.equal(retry.event.state, 'retry');
  runtime.advance(100);
  await runtime.run('worker');
  const done = await runtime.queue.reconcile(event.id, { workerId: 'checker', resolve: async () => ({ outcome: 'applied', provider_reference: 'verified-provider-ref', evidence: { source: 'provider lookup', checked_at: runtime.now() } }) });
  assert.equal(done.event.state, 'done');
  assert.equal(done.event.result_json.reconciliation.provider_reference, 'verified-provider-ref');
});

test('automatic reconciliation is bounded and malformed unknown evidence cannot break the lease', async () => {
  const runtime = testRuntime({ policy: { maxReconciliations: 1 }, implementation: { execute: async () => { throw new Error('unknown'); } } });
  const { event } = await runtime.enqueue();
  await runtime.run('worker');
  const result = await runtime.queue.reconcile(event.id, { workerId: 'checker', resolve: async () => ({ outcome: 'unknown', evidence: {} }) });
  assert.equal(result.event.lease_until, null);
  assert.equal(result.event.state, 'unknown_effect');
  await assert.rejects(runtime.queue.reconcile(event.id, { workerId: 'checker', resolve: async () => ({ outcome: 'unknown' }) }), { code: 'RECONCILIATION_LIMIT_REACHED' });
});

test('capability and channel guards block unsupported commands before transport', async () => {
  const runtime = testRuntime();
  await runtime.enqueue(outgoing({ kind: 'payment.create', payload: { payment_intent_id: '5', purpose: 'new_sale', sale_id: '1', client_id: '2', amount_minor: 100, currency: 'RUB' } }));
  const result = await runtime.run('worker');
  assert.equal(result.event.error_code, 'INTEGRATION_CAPABILITY_UNAVAILABLE');
  assert.equal(runtime.calls.length, 0);
  const other = testRuntime();
  await other.enqueue(outgoing({ payload: { ...outgoing().payload, channel_code: 'max' } }));
  assert.equal((await other.run('worker')).event.error_code, 'INTEGRATION_CHANNEL_UNAVAILABLE');
  assert.equal(other.calls.length, 0);
});

test('call dispatch rejects missing or repointed account snapshot before provider execution',async()=>{
  for(const scenario of ['missing','repointed']){
    let executions=0;
    const runtime=testRuntime({key:'sipout',implementation:{execute:async()=>{executions++;return {status:'accepted',provider_reference:'call-id',verified_account_id:'test-account'};}}});
    const payload={branch_id:'20',client_id:'300',lead_id:'500',employee_id:'400',phone:'+79990000000',...(scenario==='missing'?{}:{external_account_id:'test-account'})};
    await runtime.enqueue(outgoing({kind:'call.start',payload}),`call-${scenario}`);
    const connection=scenario==='repointed'?{...runtime.connection,external_account_id:'other-account'}:runtime.connection;
    const result=await runtime.queue.runOutboxOnce({workerId:'ci',getConnection:async()=>connection});
    assert.equal(executions,0);assert.equal(result.event.state,'failed');
    assert.equal(result.event.error_code,scenario==='missing'?'CALL_ACCOUNT_SNAPSHOT_REQUIRED':'CALL_ACCOUNT_MISMATCH');
  }
});

test('call receipt needs provider-attested effective account after possible side effect',async()=>{
  for(const scenario of ['missing','mismatch','verified']){
    let executions=0;
    const runtime=testRuntime({key:'sipout',implementation:{execute:async()=>{executions++;return {status:'accepted',provider_reference:'call-id',...(scenario==='missing'?{}:{verified_account_id:scenario==='verified'?'test-account':'other-account'})};}}});
    const payload={branch_id:'20',client_id:'300',lead_id:'500',employee_id:'400',phone:'+79990000000',external_account_id:'test-account'};
    await runtime.enqueue(outgoing({kind:'call.start',payload}),`call-proof-${scenario}`);
    const result=await runtime.run('ci');assert.equal(executions,1);
    if(scenario==='verified'){assert.equal(result.event.state,'done');assert.equal(result.event.result_json.receipt.verified_account_id,'test-account');}
    else{assert.equal(result.event.state,'unknown_effect');assert.equal(result.event.error_code,'CALL_RECEIPT_ACCOUNT_UNVERIFIED');}
  }
});

test('automation outbox guards before provider and retains unknown outcomes; manual messages bypass guard',async()=>{
 for(const scenario of ['skip','send','unknown','manual','missing-guard']){
  let calls=0,guards=0;
  const runtime=testRuntime({implementation:{execute:async()=>{calls++;if(scenario==='unknown')throw new IntegrationError('SYNTHETIC_UNKNOWN','test',{effect:'unknown'});return {status:'accepted',provider_reference:'synthetic'};}}});
  await runtime.store.transaction(tx=>runtime.queue.enqueueOutbox(tx,{connection:runtime.connection,envelope:outgoing(),operationKey:`test-${scenario}`,operationId:'500',...(scenario==='manual'?{}:{automationJobId:'123'})}));
  const result=await runtime.queue.runOutboxOnce({workerId:'ci',getConnection:async()=>runtime.connection,...(scenario==='missing-guard'?{}:{guardAutomation:async(tx,event,execute)=>{guards++;if(scenario==='manual')return {manual:true};if(scenario==='skip')return {skip:true,reason:'AUTOMATION_CONTEXT_CHANGED'};return execute();}})});
  assert.equal(guards,scenario==='missing-guard'?0:1);
  assert.equal(calls,['send','unknown','manual'].includes(scenario)?1:0);
  assert.equal(result.event.state,scenario==='unknown'?'unknown_effect':scenario==='skip'||scenario==='missing-guard'?'failed':'done');
  if(scenario==='skip')assert.equal(result.event.result_json.automation.reason,'AUTOMATION_CONTEXT_CHANGED');
  if(scenario==='unknown'){const next=await runtime.run('ci');assert.equal(next.claimed,false);assert.equal(calls,1);}
 }
});
