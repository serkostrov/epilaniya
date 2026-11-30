import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { commandDigest } from '../../modules/domain/store.mjs';
import { submission } from '../../modules/public-booking/validation.mjs';
import { publicBooking } from '../../modules/public-booking/command.mjs';
import { consumePhoneVerification, phoneHash, widgetSessionHash } from '../../modules/public-booking/verification.mjs';
import { handlePhoneVerification } from '../../modules/public-booking/verification-http.mjs';
import { handlePublicBooking } from '../../modules/public-booking/http.mjs';
import { issueSession, verifySession } from '../../modules/public-booking/session.mjs';

const config = { id:'test-widget', version:'1', networkId:'1', machineActorId:'2', sourceId:'3',
  branchIds:['10'], serviceIds:['20'], origins:['https://example.test'], frameOrigin:'https://widget.test',
  consents:[], testMode:true, phoneVerification:{required:true,methods:['sms']} };
const input = { branchId:'10', employeeId:null, serviceIds:['20'], startsAt:'2026-12-01T10:00:00.000Z',
  customer:{firstName:'Test',phone:'+79990000000'},consents:{},configVersion:'1' };
const proof = `${'a'.repeat(43)}.${'b'.repeat(43)}`;

test('receipt digest excludes only the session context of public WF-04', () => {
  const request = {...input,mode:'public_booking',phoneVerification:proof,phoneSessionHash:'first'};
  const hash = commandDigest('WF-04',request);
  assert.equal(hash,commandDigest('WF-04',{...request,phoneSessionHash:'second'}));
  assert.notEqual(hash,commandDigest('WF-04',{...request,phoneVerification:`${'a'.repeat(43)}.${'c'.repeat(43)}`}));
  assert.notEqual(hash,commandDigest('WF-04',{...request,branchId:'11'}));
  assert.notEqual(commandDigest('WF-05',request),commandDigest('WF-05',{...request,phoneSessionHash:'second'}));
  assert.notEqual(commandDigest('WF-04',{...request,mode:'visit'}),commandDigest('WF-04',{...request,mode:'visit',phoneSessionHash:'second'}));
});

test('public payload rejects a caller-supplied authentication context', () => {
  assert.throws(()=>submission({...input,phoneSessionHash:'a'.repeat(64)}), e=>e.code==='INVALID_PUBLIC_FIELDS');
});

test('public booking requires proof before client lookup', async () => {
  let lookup=false;
  const tx={networkId:'1',lock:async()=>{},list:async()=>{lookup=true;throw Error('unexpected lookup');}};
  await assert.rejects(publicBooking(tx,{id:'2'},{...input,networkId:'1',mode:'public_booking',widgetId:config.id},
    {loadConfig:async()=>config}),e=>e.code==='PHONE_VERIFICATION_REQUIRED');
  assert.equal(lookup,false);
});

test('new operation consumes proof only in its original session', async () => {
  const row={id:'a'.repeat(43),network_id:'1',widget_id:config.id,config_version:'1',session_hash:'session-a',
    phone:input.customer.phone,status:'verified',expires_at:new Date(Date.now()+60000).toISOString(),method:'sms',proof_hash:phoneHash('b'.repeat(43))};
  const updates=[];
  const store={get:async()=>row,update:async(id,patch)=>updates.push({id,patch})};
  const options={storeFactory:()=>store};
  await assert.rejects(consumePhoneVerification({operationId:'99'},config,{...input,phoneVerification:proof},{...options,sessionHash:'session-b'}),e=>e.code==='PHONE_VERIFICATION_REQUIRED');
  assert.equal(updates.length,0);
  await consumePhoneVerification({operationId:'99'},config,{...input,phoneVerification:proof},{...options,sessionHash:'session-a'});
  assert.deepEqual(updates,[{id:row.id,patch:{consumed_by:'99'}}]);
});

test('relay rejects a forged signature before database access', async t => {
  let accesses=0;
  const server=http.createServer((req,res)=>void handlePhoneVerification(req,res,{
    db:{transaction:async()=>{accesses++;throw Error('unexpected database');}},
    service:{settings:{telegram:{enabled:true,sharedSecret:'s'.repeat(32)}}},
  }));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const response=await fetch(`http://127.0.0.1:${server.address().port}/api/public-phone/telegram`,{
    method:'POST',headers:{'x-phone-relay-timestamp':String(Math.floor(Date.now()/1000)),'x-phone-relay-signature':'0'.repeat(64)},body:'{}'});
  assert.equal(response.status,403);
  assert.equal(accesses,0);
});

test('public booking derives context from the authenticated session', async t => {
  const key='k'.repeat(40),token=issueSession(config,'https://example.test',key);
  const session=verifySession(token,config,config.frameOrigin,key);
  let dispatched;
  const server=http.createServer((req,res)=>void handlePublicBooking(req,res,{
    db:{transaction:fn=>fn({networkId:'1'})},resolveBinding:()=>config,loadConfig:async()=>config,
    verify:(value,c,origin)=>verifySession(value,c,origin,key),
    execute:async(c,request)=>{dispatched=request;return {status:200,body:{ok:true,result:{booking:{reference:'99'}}}};},
  }));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const url=`http://127.0.0.1:${server.address().port}/public/booking/test-widget/book`;
  const headers={'origin':config.frameOrigin,'content-type':'application/json','x-widget-session':token,'idempotency-key':'x'.repeat(20)};
  const rejected=await fetch(url,{method:'POST',headers,body:JSON.stringify({...input,phoneSessionHash:'f'.repeat(64)})});
  assert.equal(rejected.status,422);
  assert.equal(dispatched,undefined);
  const accepted=await fetch(url,{method:'POST',headers,body:JSON.stringify({...input,phoneVerification:proof})});
  assert.equal(accepted.status,200);
  assert.equal(dispatched.phoneSessionHash,widgetSessionHash(session,token));
});

test('public provider settings expose methods but never provider credentials', async () => {
  const { publicVerificationSettings } = await import('../../modules/public-booking/verification-settings.mjs');
  const { publicConfig } = await import('../../modules/public-booking/config.mjs');
  const policy=publicVerificationSettings({required:true,secret:'core-private',
    vk:{enabled:true,clientId:'private-client',redirectUri:'https://private.example'},
    telegram:{enabled:true,sharedSecret:'relay-private',botUsername:'private-bot'},
    sms:{enabled:true,sharedSecret:'sms-private',endpoint:'https://private.example'}});
  assert.deepEqual(policy,{required:true,methods:['vk','telegram','sms']});
  const result=JSON.stringify(publicConfig({...config,phoneVerification:policy}));
  for(const secret of ['core-private','private-client','relay-private','private-bot','sms-private','private.example'])
    assert.equal(result.includes(secret),false);
});

test('Engine replays a receipt across session renewal and enforces session on new operations', async () => {
  const { Engine } = await import('../../modules/domain/engine.mjs');
  const receipts = new Map();
  const rows = new Map();
  let nextId=100, calls=0;
  function challenge(id,secret) {
    rows.set(id,{id,network_id:'1',widget_id:config.id,config_version:'1',session_hash:'session-a',
      phone:input.customer.phone,status:'verified',consumed_by:null,expires_at:new Date(Date.now()+60000).toISOString(),
      method:'sms',proof_hash:phoneHash(secret)});
  }
  challenge('a'.repeat(43),'b'.repeat(43));
  challenge('c'.repeat(43),'d'.repeat(43));
  const db={transaction:async fn=>fn({
    networkId:'1',registry:{namespaceID:'2',roles:{}},
    module:handle=>({moduleID:'3',table:'synthetic_'+handle}),
    get:async(handle,id)=>({module:handle,recordID:String(id),network_id:'1',timezone:'Europe/Moscow',revision:1}),
    list:async()=>[],lock:async()=>{},
    create:async(handle,fields)=>({recordID:String(++nextId),...fields}),update:async()=>{},audit:async()=>{},
    query:async(sql,args=[])=>{
      if(sql.startsWith('SELECT id,name FROM users')) return {rows:[{id:'10',name:'Synthetic actor'}]};
      if(sql.includes('JOIN role_members')) return {rows:[{id:'4',handle:'super-admin'}]};
      if(sql.startsWith('SELECT * FROM epilaniya_command_receipts')) return {rows:receipts.has(args[1])?[receipts.get(args[1])]:[]};
      if(sql.startsWith('INSERT INTO epilaniya_command_receipts')) {
        receipts.set(args[1],{actor_id:String(args[2]),command:args[3],request_hash:args[4],operation_id:args[5]}); return {rows:[]};
      }
      if(sql.startsWith('UPDATE epilaniya_command_receipts')) {
        Object.assign(receipts.get(args[3]),{status:args[0],response:JSON.parse(args[1])}); return {rows:[]};
      }
      return {rows:[]};
    },
  })};
  const store={get:async id=>rows.get(id),update:async(id,patch)=>Object.assign(rows.get(id),patch)};
  const engine=new Engine(db,{'WF-04':async(tx,actor,request)=>{
    calls++;
    await consumePhoneVerification(tx,config,request,{sessionHash:request.phoneSessionHash,storeFactory:()=>store});
    return {booking:{reference:'99'}};
  }},{resolveActions:async()=>['WF-04']});
  const request={...input,networkId:'1',mode:'public_booking',widgetId:config.id,phoneVerification:proof,phoneSessionHash:'session-a'};
  const committed=await engine.execute('WF-04','10',request,'booking-key');
  assert.equal(committed.status,200);
  const replay=await engine.execute('WF-04','10',{...request,phoneSessionHash:'session-b'},'booking-key');
  assert.equal(replay.replayed,true);
  assert.deepEqual(replay.body,committed.body);
  assert.equal(calls,1);
  for(const changed of [{branchId:'11'},{phoneVerification:`${'c'.repeat(43)}.${'d'.repeat(43)}`}]) {
    await assert.rejects(engine.execute('WF-04','10',{...request,...changed,phoneSessionHash:'session-b'},'booking-key'),
      e=>e.code==='IDEMPOTENCY_CONFLICT');
  }
  assert.equal(calls,1);
  const freshProof=`${'c'.repeat(43)}.${'d'.repeat(43)}`;
  const denied=await engine.execute('WF-04','10',{...request,phoneVerification:freshProof,phoneSessionHash:'session-b'},'new-booking-key');
  assert.equal(denied.status,403);
  assert.equal(denied.body.error.code,'PHONE_VERIFICATION_REQUIRED');
  assert.equal(rows.get('c'.repeat(43)).consumed_by,null);
  assert.equal(calls,2);
});
