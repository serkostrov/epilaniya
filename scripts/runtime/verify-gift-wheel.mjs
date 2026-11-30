/** Explicit isolated acceptance: native workflows, PostgreSQL readback; no providers. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {randomUUID,randomInt} from 'node:crypto';
import {Database} from '../../modules/domain/store.mjs';
import {Engine} from '../../modules/domain/engine.mjs';
import {loadHandlers} from '../../modules/domain/handlers.mjs';
import {giftBinding} from '../../modules/gift-wheel/config.mjs';
if(process.env.EPILANIYA_GIFT_LIVE!=='1')throw Error('Set EPILANIYA_GIFT_LIVE=1 for the isolated synthetic runtime only');
const fixture=JSON.parse(fs.readFileSync(process.env.GIFT_WHEEL_TEST_FIXTURE??'.runtime/gift-live-fixture.json','utf8'));
const binding=giftBinding(fixture.widgetId),base='http://127.0.0.1:18083';
assert.equal(binding.networkId,fixture.networkId);assert.equal(binding.frameOrigin,'http://127.0.0.1:18086');
const token=JSON.parse(fs.readFileSync(process.env.GIFT_WHEEL_TEST_TOKEN??'.runtime/gift-live-admin-token.json','utf8')).access_token;
const db=new Database(),networkId=binding.networkId;
const api=async(path,body)=>{const response=await fetch(base+path,{method:body?'POST':'GET',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});return{status:response.status,body:await response.json()};};
const action=(code,request,key=randomUUID())=>api('/v1/actions/'+code,{request,operationKey:key});
const bootstrap=async()=>{const r=await fetch(`${base}/public/gift-wheel/v1/${binding.id}/bootstrap`,{method:'POST',headers:{origin:binding.frameOrigin,'content-type':'application/json'},body:'{}'});assert.equal(r.status,200);return r.json();};
const spin=async(body,session,key)=>{const r=await fetch(`${base}/public/gift-wheel/v1/${binding.id}/spin`,{method:'POST',headers:{origin:binding.frameOrigin,'content-type':'application/json','x-widget-session':session,'idempotency-key':key},body:JSON.stringify(body)});return{status:r.status,body:await r.json()};};
const counts=()=>db.transaction(async tx=>Object.fromEntries(await Promise.all(['visits','visit_items','reservations','sales','sale_items','money_movements','receivables','payment_allocations','payment_intents','refunds','accounting_entries','client_products','client_product_units','product_movements','service_deliveries','payroll_lines','integration_events'].filter(h=>db.registry.modules[h]).map(async h=>[h,(await tx.list(h,{limit:10000})).length]))),{networkId});
let original;
try{
 const info=(await db.pool.query("SELECT current_setting('data_directory') AS data,current_setting('listen_addresses') AS listen")).rows[0];assert.equal(fs.realpathSync(info.data),fs.realpathSync('.runtime/postgres'));assert.equal(info.listen,'127.0.0.1');
 await db.transaction(async tx=>{assert.match((await tx.get('networks',networkId)).code,/^(TEST_|CI_)/);assert.equal((await tx.list('integration_connections',{limit:1000})).filter(c=>c.enabled).length,0);},{networkId});
 original=(await api('/v1/gift-wheel/settings?networkId='+networkId)).body;
 assert.ok(original.version&&original.settings.enabled);assert.equal(original.settings.maxAttempts,1);assert.equal(original.settings.attemptPeriod,'lifetime');
 const before=await counts(),boot=await bootstrap(),key=randomUUID(),phone='+7999'+randomInt(1000000,9999999);
 const body={configVersion:boot.config.version,customer:{firstName:'TEST gift native acceptance',phone},consents:Object.fromEntries(boot.config.consents.map(c=>[c.id,true])),attribution:{utmSource:'TEST_NATIVE',utmCampaign:'TEST_GIFT_WHEEL'},website:''};
 const results=await Promise.all([spin(body,boot.session,key),spin(body,boot.session,key)]);
 results.forEach(r=>assert.equal(r.status,200,JSON.stringify(r.body)));assert.deepEqual(results[0].body,results[1].body);
 const gift=results[0].body.gift;assert.match(gift.code,/^[A-F0-9]{32}$/);assert.equal(Object.keys(gift).length,6);
 const saved=await db.transaction(async tx=>{const rows=(await tx.query('SELECT * FROM epilaniya_gift_wheel_gifts WHERE network_id=$1 AND operation_key=$2',[networkId,`gift-wheel:${binding.id}:${key}`])).rows;assert.equal(rows.length,1);const row=rows[0],lead=await tx.get('leads',String(row.lead_id)),client=await tx.get('clients',String(row.client_id)),touch=await tx.get('touchpoints',lead.touchpoint_id);assert.equal(lead.source_id,fixture.sourceId);assert.equal(lead.stage_id,fixture.stageId);assert.equal(lead.branch_id,fixture.branchId);assert.equal(client.first_name,body.customer.firstName);assert.equal(touch.utm_source,'TEST_NATIVE');assert.equal(touch.evidence_json.customer.firstName,body.customer.firstName);assert.equal(touch.evidence_json.customer.phone,phone);assert.equal(touch.evidence_json.consents[0].accepted,true);assert.equal((await tx.list('sales_tasks',{where:{lead_id:lead.recordID}})).length,1);return{leadId:lead.recordID,clientId:client.recordID};},{networkId});
 const conflict=await spin({...body,customer:{...body.customer,firstName:'TEST different'}},boot.session,key);assert.equal(conflict.status,409);assert.equal(conflict.body.error.code,'IDEMPOTENCY_CONFLICT');
 const repeat=await spin(body,boot.session,randomUUID());assert.equal(repeat.status,429);assert.equal(repeat.body.error.code,'GIFT_ATTEMPTS_EXCEEDED');
 const disabled=await action('WF-24',{networkId,mode:'gift_wheel_settings',expectedVersion:original.version,settings:{...original.settings,enabled:false}});assert.equal(disabled.status,200,JSON.stringify(disabled.body));
 const renewed=await bootstrap();assert.equal(renewed.config.enabled,false);assert.deepEqual((await spin(body,renewed.session,key)).body,results[0].body);
 let current=(await api('/v1/gift-wheel/settings?networkId='+networkId)).body;
 assert.equal((await action('WF-24',{networkId,mode:'gift_wheel_settings',expectedVersion:current.version,settings:original.settings})).status,200);
 let found=(await api('/v1/gift-wheel/gifts?'+new URLSearchParams({networkId,code:gift.code}))).body.gifts[0];assert.equal(found.leadId,saved.leadId);assert.equal(found.state,'issued');
 const statusRequest={networkId,mode:'gift_wheel_status',leadId:saved.leadId,giftCode:gift.code,giftState:'confirmed',expectedGiftRevision:found.revision},statusKey=randomUUID();
 const confirmed=await action('WF-03',statusRequest,statusKey);assert.equal(confirmed.status,200,JSON.stringify(confirmed.body));const statusReplay=await action('WF-03',statusRequest,statusKey);assert.equal(statusReplay.body.operationId,confirmed.body.operationId);assert.deepEqual(statusReplay.body.result,confirmed.body.result);
 assert.equal((await action('WF-03',{...statusRequest,giftState:'used',expectedGiftRevision:2})).status,200);
 found=(await api('/v1/gift-wheel/gifts?'+new URLSearchParams({networkId,leadId:saved.leadId}))).body.gifts[0];assert.equal(found.state,'used');
 const machineCredential=JSON.parse(fs.readFileSync(`.runtime/gift-wheel-${binding.id}-client.json`,'utf8'));
 const nativeToken=await fetch('http://127.0.0.1:18082/auth/oauth2/token',{method:'POST',headers:{authorization:'Basic '+Buffer.from(`${machineCredential.clientID}:${machineCredential.clientSecret}`).toString('base64'),'content-type':'application/x-www-form-urlencoded'},body:'grant_type=client_credentials&scope=api'}).then(r=>r.json());assert.ok(nativeToken.access_token);
 const machineSettings=await fetch(base+'/v1/gift-wheel/settings?networkId='+networkId,{headers:{authorization:'Bearer '+nativeToken.access_token}});assert.equal(machineSettings.status,403);
 const raw=await fetch(base+'/v1/actions/WF-02',{method:'POST',headers:{authorization:'Bearer '+nativeToken.access_token,'content-type':'application/json'},body:JSON.stringify({operationKey:randomUUID(),request:{networkId,sourceId:fixture.sourceId,fullName:'MUST NOT CREATE'}})});assert.equal(raw.status,403);
 const nativeLeadPath=`http://127.0.0.1:18082/api/compose/namespace/${db.registry.namespaceID}/module/${db.registry.modules.leads.moduleID}/record/`;
 for(const method of ['GET','POST']){const denied=await fetch(nativeLeadPath,{method,headers:{authorization:'Bearer '+nativeToken.access_token,'content-type':'application/json'},...(method==='POST'?{body:JSON.stringify({values:[]})}:{})});const text=await denied.text();let data;try{data=JSON.parse(text);}catch{}assert.ok(data?.error||/^Error: not allowed to (read|create)/.test(text),'Machine direct native read/write must be denied');}
 const faultPhone='+7999'+randomInt(1000000,9999999),faultKey='gift-failure:'+randomUUID();
 const faultDb={transaction:(fn,options)=>db.transaction(async tx=>{const create=tx.create.bind(tx);tx.create=async(handle,...args)=>{if(handle==='sales_tasks')throw Error('synthetic task persistence failure');return create(handle,...args);};return fn(tx);},options)};
 const failed=await new Engine(faultDb,await loadHandlers()).execute('WF-02',binding.machineActorId,{...body,networkId,mode:'public_gift_wheel',widgetId:binding.id,customer:{firstName:'TEST rollback gift',phone:faultPhone}},faultKey);assert.equal(failed.status,500);
 await db.transaction(async tx=>{assert.equal((await tx.list('client_contacts',{where:{kind:'phone',normalized_value:faultPhone,active:'true'}})).length,0);assert.equal((await tx.query('SELECT code FROM epilaniya_gift_wheel_gifts WHERE network_id=$1 AND operation_key=$2',[networkId,faultKey])).rows.length,0);},{networkId});
 const after=await counts();assert.deepEqual(after,before,'Gift must not create financial/visit/provider facts');
 console.log(JSON.stringify({ok:true,checks:['native WF-24 settings','public native WF-02','concurrent identical delivery','single client/deal/task/gift','source and consent snapshot','changed key conflict','persistent phone attempt limit','retry with disabled config and renewed session','manager code lookup','native WF-03 confirmed and used','status replay','machine settings, staff-mode and direct native read/write denied','canonical rollback after task persistence failure','no financial/visit/outbound effects'],counts:after}));
}finally{
 if(original){const current=await api('/v1/gift-wheel/settings?networkId='+networkId);if(current.body.version!==original.version){const restored=await action('WF-24',{networkId,mode:'gift_wheel_settings',expectedVersion:current.body.version,settings:original.settings});assert.equal(restored.status,200);}}
 await db.close();
}
