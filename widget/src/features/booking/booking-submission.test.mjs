import test from 'node:test';
import assert from 'node:assert/strict';
import {BookingRequestError,BookingSubmission} from './booking-submission.ts';

const context={api:'http://127.0.0.1:18183',widgetId:'test-widget',parentOrigin:'http://127.0.0.1:18087'};
const display={branchName:'TEST branch',timezone:'Europe/Moscow'};
const body=()=>({branchId:'10',employeeId:'20',serviceIds:['30'],startsAt:'2026-12-01T08:00:00.000Z',customer:{firstName:'TEST',phone:'+79990000000'},consents:{test:true},configVersion:'2'});
const receipt=(patch={})=>({ok:true,booking:{reference:'100',startsAt:body().startsAt,endsAt:'2026-12-01T08:30:00.000Z',totalMinor:'100000',...patch}});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const fail=async()=>{throw new TypeError('Network disconnected');};

test('network, timeout and server errors preserve the exact request and key until a confirmed replay',async t=>{
 for(const failure of [new TypeError('Network disconnected'),new BookingRequestError('Timeout',408),new BookingRequestError('Server error',500),new BookingRequestError('Gateway',502),new BookingRequestError('Unavailable',503)])await t.test(failure.message,async()=>{
  const submission=new BookingSubmission(),payload=body(),sent=[];let keys=0;
  const key=()=>`operation-${++keys}`;
  const result=await submission.submit(context,payload,display,async envelope=>{sent.push(envelope);throw failure;},key);
  assert.equal(result.unknown,true);assert.ok(submission.intent);assert.equal(submission.pending,false);
  const captured=submission.intent;
  payload.customer.firstName='Changed after unknown';
  const blocked=await submission.submit(context,payload,display,async()=>{assert.fail('changed body must not be sent');},key);
  assert.equal(blocked.unknown,true);assert.equal(submission.intent,captured);
  assert.equal(JSON.parse(captured.body).customer.firstName,'TEST');
  const retried=await submission.submit(context,JSON.parse(captured.body),{...display,branchName:'Changed label'},async envelope=>{sent.push(envelope);return receipt();},key);
  assert.deepEqual(sent,[captured,captured]);assert.equal(keys,1);
  assert.equal(retried.booking.reference,'100');assert.equal(retried.booking.branchName,'TEST branch');
  assert.equal(submission.intent,null);
 });
});

test('unknown result cannot move to another API, widget link or parent origin',async t=>{
 for(const patch of [{api:'http://127.0.0.1:18083'},{widgetId:'another-widget'},{parentOrigin:'https://different.example'}])await t.test(Object.keys(patch)[0],async()=>{
  const submission=new BookingSubmission();await submission.submit(context,body(),display,fail);
  const original=submission.intent,next={...context,...patch};
  assert.equal(submission.permitsContext(next),false);
  const result=await submission.submit(next,body(),display,async()=>{assert.fail('must not send to a new context');});
  assert.equal(result.unknown,true);assert.equal(submission.intent,original);
 });
});

test('refreshing the session for the same link permits only the stored envelope, including the old config version',async()=>{
 const submission=new BookingSubmission();await submission.submit(context,body(),display,fail);
 const original=submission.intent,refreshed={...context,session:'fresh-token'};
 assert.equal(submission.permitsContext(refreshed),true);
 const changed=await submission.submit(refreshed,{...body(),configVersion:'3'},display,async()=>{assert.fail('must retain original version');});
 assert.equal(changed.unknown,true);
 const result=await submission.submit(refreshed,JSON.parse(original.body),display,async envelope=>{
  assert.equal(envelope,original);assert.equal(JSON.parse(envelope.body).configVersion,'2');return receipt();
 });
 assert.equal(result.booking.reference,'100');
});

test('authentication, publication and rate-limit failures during retry do not prove the earlier booking failed',async t=>{
 for(const [status,code]of [[401,'EMBED_SESSION_EXPIRED'],[403,'ORIGIN_FORBIDDEN'],[404,'WIDGET_NOT_FOUND'],[409,'WIDGET_CONFIG_CHANGED'],[429,'RATE_LIMIT']])await t.test(code,async()=>{
  const submission=new BookingSubmission();await submission.submit(context,body(),display,fail);const original=submission.intent;
  const result=await submission.submit(context,body(),display,async()=>{throw new BookingRequestError('Preflight rejected',status,code);});
  assert.equal(result.unknown,true);assert.equal(submission.intent,original);
 });
});

test('a confirmed transactional conflict resolves uncertainty and permits a new slot with a new key',async()=>{
 const submission=new BookingSubmission();await submission.submit(context,body(),display,fail,()=> 'original-key');
 const conflict=await submission.submit(context,body(),display,async()=>{throw new BookingRequestError('Occupied',409,'SLOT_TAKEN');});
 assert.equal(conflict.unknown,false);assert.equal(submission.intent,null);
 const next={...body(),startsAt:'2026-12-01T09:00:00.000Z'};
 const result=await submission.submit(context,next,display,async envelope=>{
  assert.equal(envelope.key,'next-key');return receipt({startsAt:next.startsAt,endsAt:'2026-12-01T09:30:00.000Z'});
 },()=> 'next-key');
 assert.equal(result.booking.startsAt,next.startsAt);
});

test('a first confirmed validation rejection permits corrections without creating an unknown operation',async()=>{
 const submission=new BookingSubmission();
 const result=await submission.submit(context,body(),display,async()=>{throw new BookingRequestError('Consent required',422,'CONSENT_REQUIRED');});
 assert.equal(result.unknown,false);assert.equal(submission.intent,null);
 assert.equal(submission.permitsContext({...context,widgetId:'different-link'}),true);
});

test('an error envelope with a successful HTTP status does not establish rejection',async()=>{
 const submission=new BookingSubmission();
 const result=await submission.submit(context,body(),display,async()=>{
  throw new BookingRequestError('Inconsistent response',200,'SLOT_TAKEN');
 });
 assert.equal(result.unknown,true);assert.ok(submission.intent);
});

test('missing or mismatched booking receipts never produce success',async t=>{
 for(const [name,response]of [
  ['no explicit success',{booking:receipt().booking}],
  ['false success',{...receipt(),ok:false}],
  ['no booking',{ok:true}],
  ['wrong visit time',receipt({startsAt:'2026-12-02T08:00:00.000Z'})],
  ['empty reference',receipt({reference:''})],
  ['unknown end',receipt({endsAt:undefined})],
  ['empty interval',receipt({endsAt:body().startsAt})],
  ['invalid amount',receipt({totalMinor:'not-money'})],
 ])await t.test(name,async()=>{
  const submission=new BookingSubmission(),result=await submission.submit(context,body(),display,async()=>response);
  assert.equal(result.unknown,true);assert.ok(submission.intent);assert.equal('booking' in result,false);
 });
});

test('an in-flight attempt excludes duplicate submission and context changes',async()=>{
 const submission=new BookingSubmission(),pending=deferred();let calls=0;
 const first=submission.submit(context,body(),display,()=>{calls++;return pending.promise;});
 assert.equal(submission.pending,true);assert.equal(submission.permitsContext({...context,widgetId:'another'}),false);
 assert.deepEqual(await submission.submit(context,body(),display,async()=>{calls++;return receipt();}),{ignored:true});
 pending.resolve(receipt());assert.equal((await first).booking.reference,'100');assert.equal(calls,1);
});

test('a late reply from a disposed form cannot clear its intent or report success in another lifecycle',async()=>{
 const submission=new BookingSubmission(),pending=deferred();
 const first=submission.submit(context,body(),display,()=>pending.promise);const original=submission.intent;
 submission.stop();submission.activate();pending.resolve(receipt());
 assert.deepEqual(await first,{ignored:true});assert.equal(submission.intent,original);
 assert.equal(submission.permitsContext({...context,widgetId:'another'}),false);
});

test('expired session refresh changes only the token and requires an explicit exact-envelope replay',async()=>{
 const submission=new BookingSubmission();await submission.submit(context,body(),display,fail,()=> 'original-key');
 const original=submission.intent;
 await submission.submit(context,body(),display,async()=>{throw new BookingRequestError('Expired',401,'EMBED_SESSION_EXPIRED');});
 const token=await submission.refreshSession(context,'http://127.0.0.1:18086',async()=>({session:'fresh-token',config:{id:context.widgetId,frameOrigin:'http://127.0.0.1:18086'}}));
 assert.equal(token,'fresh-token');assert.equal(submission.intent,original);assert.equal(submission.pending,false);
 const result=await submission.submit({...context,session:token},body(),display,async envelope=>{assert.equal(envelope,original);return receipt();});
 assert.equal(result.booking.reference,'100');
});

test('session refresh never changes link or trusts a different widget/frame bootstrap',async()=>{
 const submission=new BookingSubmission();await submission.submit(context,body(),display,fail);const original=submission.intent;
 assert.equal(await submission.refreshSession({...context,widgetId:'different'},context.parentOrigin,async()=>assert.fail('wrong context must not load')),null);
 for(const config of [{id:'different',frameOrigin:context.parentOrigin},{id:context.widgetId,frameOrigin:'https://other.example'}]){
  await assert.rejects(submission.refreshSession(context,context.parentOrigin,async()=>({session:'new',config})),/обновить подключение/);
  assert.equal(submission.intent,original);
 }
});

test('failed refresh and config changes preserve the unresolved request',async()=>{
 const submission=new BookingSubmission();await submission.submit(context,body(),display,fail);const original=submission.intent;
 await assert.rejects(submission.refreshSession(context,context.parentOrigin,fail),/Network disconnected/);
 const token=await submission.refreshSession(context,context.parentOrigin,async()=>({session:'new-version-token',config:{id:context.widgetId,frameOrigin:context.parentOrigin,version:'3'}}));
 assert.equal(token,'new-version-token');assert.equal(submission.intent,original);
 const result=await submission.submit(context,body(),display,async()=>{throw new BookingRequestError('Config changed',409,'WIDGET_CONFIG_CHANGED');});
 assert.equal(result.unknown,true);assert.equal(submission.intent,original);
});

test('late bootstrap after lifecycle replacement is ignored',async()=>{
 const submission=new BookingSubmission();await submission.submit(context,body(),display,fail);
 const pending=deferred(),refresh=submission.refreshSession(context,context.parentOrigin,()=>pending.promise);
 submission.stop();submission.activate();pending.resolve({session:'late',config:{id:context.widgetId,frameOrigin:context.parentOrigin}});
 assert.equal(await refresh,null);assert.ok(submission.intent);
});

test('an unknown booking retries the original phone proof even after a session refresh or proof expiration', async () => {
 const submission = new BookingSubmission();
 const original = { ...body(), phoneVerification: 'proof-before-expiry' };
 const sent = [];
 await submission.submit(context, original, display, async intent => { sent.push(intent); throw new TypeError('connection lost'); }, () => 'proof-operation');
 const stored = submission.intent;
 const refreshed = { ...context, session: 'new-session' };
 const changed = await submission.submit(refreshed, { ...original, phoneVerification: 'new-proof' }, display, async () => assert.fail('changed proof must not be sent'));
 assert.equal(changed.unknown, true);
 assert.equal(submission.intent, stored);
 const result = await submission.submit(refreshed, JSON.parse(stored.body), display, async intent => { sent.push(intent); return receipt(); });
 assert.equal(result.booking.reference, '100');
 assert.deepEqual(sent, [stored, stored]);
 assert.equal(JSON.parse(sent[1].body).phoneVerification, 'proof-before-expiry');
});
