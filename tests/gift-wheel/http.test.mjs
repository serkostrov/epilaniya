import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { handleGiftWheel, issueGiftSession, verifyGiftSession, dispatchGiftWheel, createGiftRateLimiter } from '../../modules/gift-wheel/http.mjs';
import { commandDigest } from '../../modules/domain/store.mjs';
import { DomainError } from '../../modules/domain/errors.mjs';
const binding = { id:'wheel-test',networkId:'1',machineActorId:'2',origins:['https://site.test'],frameOrigin:'https://frame.test' };
const secret = 'x'.repeat(40);
const spin = {configVersion:'v1',customer:{firstName:'TEST',phone:'+79990000000'},consents:{legal:true},website:''};
const gift = {code:'TEST123',prizeId:'p',label:'Тест',expiresAt:'2027-01-01',state:'active',afterWinText:'Тест'};
const settings = { ...binding,version:'v1',enabled:true,title:'Тест',prizes:[{id:'p',label:'Тест',weight:9}],consents:[{id:'legal',text:'Тест',url:'https://site.test/legal',required:true}],sourceId:'PRIVATE'};
test('session binds widget, origin and current binding but not settings revision', () => {
 const token = issueGiftSession(binding, 'https://site.test', secret);
 assert.equal(verifyGiftSession(token,binding,'https://frame.test',secret).widgetId,binding.id);
 assert.throws(() => verifyGiftSession(token,{...binding,origins:[]},'https://frame.test',secret));
 assert.throws(() => verifyGiftSession(token,binding,'https://evil.test',secret));
 assert.throws(() => verifyGiftSession(token+'x',binding,'https://frame.test',secret));
 assert.throws(() => verifyGiftSession(token,{...binding,machineActorId:'3'},'https://frame.test',secret));
});
test('HTTP origin, strict payload, projection and retry retain original request across new sessions', async t => {
 let calls=[];
 const db={transaction:fn=>fn({networkId:'1'})};
 const server=http.createServer(async(req,res)=>{if(!await handleGiftWheel(req,res,{db,resolveBinding:()=>binding,loadConfig:async()=>settings,issue:(b,o)=>issueGiftSession(b,o,secret),verify:(s,b,o)=>verifyGiftSession(s,b,o,secret),execute:async(b,r,k)=>{calls.push({r,k});return {status:200,body:{ok:true,result:{gift:{...gift,phone:'PRIVATE'},leadId:'PRIVATE'}}};}})){res.writeHead(404);res.end();}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());
 const base=`http://127.0.0.1:${server.address().port}/public/gift-wheel/v1/wheel-test`;
 const post=(action,body,origin,headers={})=>fetch(`${base}/${action}`,{method:'POST',headers:{origin,'content-type':'application/json',...headers},body:JSON.stringify(body)});
 assert.equal((await post('bootstrap',{},'https://evil.test')).status,403);
 const boot=await (await post('bootstrap',{},binding.origins[0])).json();
 assert.equal(boot.config.enabled,true);assert.deepEqual(boot.config.prizes,[{id:'p',label:'Тест'}]);assert.equal(boot.config.sourceId,undefined);
 const headers={'x-widget-session':boot.session,'idempotency-key':'a'.repeat(20)};
 assert.equal((await post('spin',spin,binding.origins[0],headers)).status,403);
 for(const bad of [{...spin,networkId:'9'},{...spin,customer:{...spin.customer,clientId:'9'}},{...spin,website:'bot'}]) assert.equal((await post('spin',bad,binding.frameOrigin,headers)).status,422);
 let response=await (await post('spin',spin,binding.frameOrigin,headers)).json();assert.deepEqual(response,{ok:true,gift});
 settings.enabled=false;settings.version='v2';
 const renewed=await (await post('bootstrap',{},binding.frameOrigin)).json();
 response=await (await post('spin',spin,binding.frameOrigin,{...headers,'x-widget-session':renewed.session})).json();assert.deepEqual(response,{ok:true,gift});
 assert.deepEqual(calls[0],calls[1]);assert.equal(calls[0].k,'gift-wheel:wheel-test:'+'a'.repeat(20));
});
test('native failure recovers only exact receipt and checks live authorization', async () => {
 const request={...spin,networkId:'1',mode:'public_gift_wheel',widgetId:binding.id},key='gift-wheel:wheel-test:'+'a'.repeat(20),hash=commandDigest('WF-02',request);
 let checked=0;
 const receipt={network_id:'1',operation_key:key,actor_id:'2',command:'WF-02',request_hash:hash,status:200,response:{ok:true,result:{gift}}};
 const options={flow:{workflowID:'1',stepID:'2'},native:async()=>{throw new DomainError('NATIVE_ACCESS_UNAVAILABLE','private',503);},db:{pool:{query:async()=>({rows:[receipt]})}},checkReplay:async()=>{checked++;}};
 assert.deepEqual(await dispatchGiftWheel(binding,request,key,options),{status:200,body:receipt.response});assert.equal(checked,1);
 receipt.actor_id='9';await assert.rejects(dispatchGiftWheel(binding,request,key,options));assert.equal(checked,1);
});
test('limiter enforces spin separately and ignores spoofed forwarding from non-loopback peer',()=>{
 const limiter=createGiftRateLimiter({now:()=>0});const match=['','wheel-test','spin'];
 const req={method:'POST',socket:{remoteAddress:'192.0.2.10'},headers:{'x-real-ip':'192.0.2.20'},rawHeaders:['X-Real-IP','192.0.2.20']};
 for(let i=0;i<10;i++)assert.equal(limiter.check(req,match),0);
 req.headers['x-real-ip']='192.0.2.21';assert.equal(limiter.check(req,match),60);
});

test('canonical rejections are distinct from an unknown native result',async t=>{
 let rejection={status:422,body:{ok:false,error:{code:'INVALID_PHONE',message:'private detail'}}};
 const db={transaction:fn=>fn({networkId:'1'})};
 const server=http.createServer((req,res)=>handleGiftWheel(req,res,{db,resolveBinding:()=>binding,loadConfig:async()=>settings,issue:(b,o)=>issueGiftSession(b,o,secret),verify:(s,b,o)=>verifyGiftSession(s,b,o,secret),execute:async()=>rejection}));
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());
 const session=issueGiftSession(binding,binding.frameOrigin,secret);
 const call=()=>fetch(`http://127.0.0.1:${server.address().port}/public/gift-wheel/v1/wheel-test/spin`,{method:'POST',headers:{origin:binding.frameOrigin,'content-type':'application/json','x-widget-session':session,'idempotency-key':'b'.repeat(20)},body:JSON.stringify(spin)}).then(r=>r.json());
 assert.equal((await call()).error.code,'INVALID_PHONE');
 rejection={status:422,body:{ok:false,error:{code:'SOURCE_INACTIVE',message:'private source'}}};
 const failed=await call();assert.equal(failed.error.code,'GIFT_REJECTED');assert.ok(!failed.error.message.includes('private'));
 rejection={status:503,body:{ok:false,error:{code:'NATIVE_ACCESS_UNAVAILABLE',message:'private native'}}};
 assert.equal((await call()).error.code,'GIFT_UNAVAILABLE');
});
