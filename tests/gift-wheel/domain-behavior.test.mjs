import test from 'node:test';
import assert from 'node:assert/strict';
import {publicGiftWheel,giftWheelStatus} from '../../modules/gift-wheel/command.mjs';
import {defaultGiftSettings} from '../../modules/gift-wheel/validation.mjs';
import {readGifts} from '../../modules/gift-wheel/gifts.mjs';
import {readGiftSettings,saveGiftSettings} from '../../modules/gift-wheel/settings.mjs';
const fail=code=>error=>error.code===code;
const actor={id:'2',networkId:'1',superuser:true,roles:[],branches:[],allowedActions:['WF-03','WF-24']};
const input={networkId:'1',mode:'public_gift_wheel',widgetId:'widget',configVersion:'v',customer:{firstName:'Новый',phone:'8 (999) 000-00-00'},consents:{personal:true}};
const config={...structuredClone(defaultGiftSettings),networkId:'1',machineActorId:'2',version:'v',enabled:true,legalReady:true,sourceId:'30',initialStageId:'70',policyUrl:'https://example.org/policy',consents:[{id:'personal',text:'Согласие',required:true}],prizes:[{id:'zero',label:'Нулевой вес',weight:0},{id:'win',label:'Подарок',weight:1}]};
function fixture({contacts,active=true,history=[]}={}){
 const db={clients:[{recordID:'60',module:'clients',network_id:'1',active,full_name:'Прежнее имя',revision:7}],client_contacts:contacts??[{recordID:'61',client_id:'60',kind:'phone',normalized_value:'+79990000000',active:true}],channels:[{recordID:'30',module:'channels',network_id:'1',active:true}],lifecycle_states:[{recordID:'70',module:'lifecycle_states',network_id:'1',entity_kind:'lead',active:true,is_terminal:false}],leads:[],touchpoints:[],sales_tasks:[],gifts:structuredClone(history)};
 let id=100;const locks=[];const tx={networkId:'1',operationId:'90',lock:async k=>locks.push(k),list:async(h,{where={}}={})=>(db[h]??[]).filter(x=>Object.entries(where).every(([k,v])=>String(x[k])===String(v))),get:async(h,id)=>{const row=(db[h]??[]).find(x=>x.recordID===id);if(!row)throw Error(`missing ${h}:${id}`);return row;},create:async(h,v)=>{const row={...v,recordID:String(++id),network_id:'1',module:h,revision:1};(db[h]??=[]).push(row);return row;},update:async(h,id,v)=>{const row=(db[h]??[]).find(x=>x.recordID===id);Object.assign(row,v,{revision:row.revision+1});return row;},audit:async()=>{},query:async(sql,args)=>{
  if(sql.startsWith('SELECT count')){const cutoff=sql.includes('interval')?Date.now()-args[3]*86400000:-Infinity;return{rows:[{count:db.gifts.filter(x=>x.networkId===args[0]&&x.widgetId===args[1]&&x.phone===args[2]&&x.issuedAt>=cutoff).length}]};}
  if(sql.startsWith('INSERT INTO epilaniya_gift')){db.gifts.push({networkId:args[0],widgetId:args[1],phone:args[4],issuedAt:Date.parse(args[11]),code:args[7]});return{rows:[]};}throw Error('unexpected query');
 }};return{db,tx,locks};
}
const issue=(f,c=config,key='operation-1')=>publicGiftWheel(f.tx,actor,input,{key,loadConfig:async()=>c});
test('known active owner keeps profile, creates one lead/task and never selects a zero-weight prize',async()=>{
 const f=fixture(),before=structuredClone(f.db.clients[0]);const result=await issue(f);assert.deepEqual(f.db.clients[0],before);assert.equal(result.gift.prizeId,'win');assert.equal(f.db.leads[0].client_id,'60');assert.equal(f.db.touchpoints[0].evidence_json.customer.firstName,'Новый');assert.equal(f.db.touchpoints[0].evidence_json.customer.phone,'+79990000000');assert.match(f.db.sales_tasks[0].title,/Подарок/);assert.equal(f.db.sales_tasks[0].assigned_to,null);assert.ok(Date.parse(f.db.sales_tasks[0].due_at)-Date.now()>29*60000);assert.ok(f.locks.includes('contact:1:phone:+79990000000'));assert.ok(f.locks.includes('gift-attempt:1:widget:+79990000000'));assert.deepEqual(Object.keys(result),['gift']);
});
test('ambiguous or inactive owner never creates a lead',async()=>{
 const ambiguous=fixture({contacts:[{client_id:'60',kind:'phone',normalized_value:'+79990000000',active:true},{client_id:'62',kind:'phone',normalized_value:'+79990000000',active:true}]});await assert.rejects(issue(ambiguous),fail('CONTACT_REVIEW_REQUIRED'));assert.equal(ambiguous.db.leads.length,0);
 const inactive=fixture({active:false});await assert.rejects(issue(inactive),fail('CLIENT_INACTIVE'));assert.equal(inactive.db.leads.length,0);
});
test('lifetime includes old attempts, rolling window excludes older attempts and counts recent ones',async()=>{
 const old={networkId:'1',widgetId:'widget',phone:'+79990000000',issuedAt:Date.now()-31*86400000};const f=fixture({history:[old]});await assert.rejects(issue(f),fail('GIFT_ATTEMPTS_EXHAUSTED'));const rolling={...config,attemptPeriod:'rolling_days',attemptWindowDays:30};await issue(f,rolling);await assert.rejects(issue(f,rolling,'operation-2'),fail('GIFT_ATTEMPTS_EXHAUSTED'));assert.equal(f.db.gifts.length,2);
});
test('expired gift is shown as expired and cannot be used even if confirmed',async()=>{
 const row={code:'A'.repeat(32),state:'confirmed',revision:2,label:'Подарок',lead_id:'60',issued_at:new Date(Date.now()-86400000),expires_at:new Date(Date.now()-1000)};
 const lead={recordID:'60',module:'leads',network_id:'1'};const tx={networkId:'1',get:async()=>lead,query:async(sql)=>sql.startsWith('SELECT')?{rows:[row]}:assert.fail('expired gift must not be updated'),audit:async()=>assert.fail('expired gift must not be audited as used')};
 const result=await readGifts(tx,actor,{leadId:'60'});assert.equal(result.gifts[0].state,'expired');assert.equal(result.gifts[0].nextStep,null);await assert.rejects(giftWheelStatus(tx,actor,{networkId:'1',mode:'gift_wheel_status',leadId:'60',giftCode:row.code,giftState:'used',expectedGiftRevision:2}),fail('GIFT_EXPIRED'));
});
test('settings read and save require WF-24',async()=>{
 const restricted={...actor,superuser:false,allowedActions:[],roles:[]};const tx={networkId:'1',list:async()=>assert.fail('no read before authorization'),lock:async()=>assert.fail('no lock before authorization')};await assert.rejects(readGiftSettings(tx,restricted),fail('ROLE_FORBIDDEN'));await assert.rejects(saveGiftSettings(tx,restricted,{networkId:'1',mode:'gift_wheel_settings',expectedVersion:'x',settings:{}}),fail('ROLE_FORBIDDEN'));
});
test('rolling period includes the exact boundary but excludes one millisecond before it',async(t)=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-01-31T12:00:00Z')});
 const c={...config,attemptPeriod:'rolling_days',attemptWindowDays:30};const boundary=Date.now()-30*86400000;const history=issuedAt=>[{networkId:'1',widgetId:'widget',phone:'+79990000000',issuedAt}];
 await assert.rejects(issue(fixture({history:history(boundary)}),c),fail('GIFT_ATTEMPTS_EXHAUSTED'));
 const earlier=fixture({history:history(boundary-1)});assert.equal((await issue(earlier,c)).gift.prizeId,'win');
});
test('a new client receives the canonical first-source link without changing another profile',async()=>{
 const f=fixture({contacts:[]});const previous=structuredClone(f.db.clients[0]);await issue(f);
 const created=f.db.clients.find(c=>c.recordID!==previous.recordID);
 assert.equal(created.first_source_id,'30');assert.equal(created.first_touchpoint_id,f.db.touchpoints[0].recordID);
 assert.deepEqual(f.db.clients[0],previous);assert.equal(f.db.leads[0].client_id,created.recordID);
});
