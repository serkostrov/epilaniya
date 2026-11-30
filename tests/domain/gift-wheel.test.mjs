import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultGiftSettings,validateSettings,validateSubmission} from '../../modules/gift-wheel/validation.mjs';
import {giftWheelStatus,publicGiftWheel} from '../../modules/gift-wheel/command.mjs';
import {readGifts} from '../../modules/gift-wheel/gifts.mjs';
import {authorizeLifecycleEdit} from '../../modules/domain/access/auth.mjs';
const valid=()=>({...structuredClone(defaultGiftSettings),enabled:true,legalReady:true,sourceId:'1',initialStageId:'2',prizes:[{id:'p',label:'Подарок',weight:1}],policyUrl:'https://example.org/policy',consents:[{id:'personal',text:'Согласие',required:true}]});
const code=x=>error=>error.code===x;
const actor={id:'1',networkId:'1',superuser:true,roles:[],branches:[],allowedActions:['WF-03']};
test('publication requires legal consent, valid limits and nonzero prize weights',()=>{
 assert.equal(validateSettings(valid()).enabled,true);
 for(const patch of [{legalReady:false},{policyUrl:''},{consents:[]},{prizes:[{id:'p',label:'A',weight:0}]},{maxAttempts:0},{pages:['https://evil.test']},{extra:true}])assert.throws(()=>validateSettings({...valid(),...patch}),code('GIFT_INPUT_INVALID'));
 assert.throws(()=>authorizeLifecycleEdit('lifecycle_transitions',{entity_kind:'gift_wheel'},{}),code('COMMAND_REQUIRED'));
});
test('public input rejects unexpected fields and honeypot',()=>{
 const r={networkId:'1',mode:'public_gift_wheel',widgetId:'widget',configVersion:'v',customer:{firstName:'А',phone:'+79990000000'},consents:{personal:true}};
 validateSubmission(r);assert.throws(()=>validateSubmission({...r,website:'spam'}),code('GIFT_INPUT_INVALID'));assert.throws(()=>validateSubmission({...r,customer:{...r.customer,clientId:'1'}}),code('GIFT_INPUT_INVALID'));
});
test('disabled or changed config is rejected before writes',async()=>{
 const r={networkId:'1',mode:'public_gift_wheel',widgetId:'widget',configVersion:'v',customer:{firstName:'А',phone:'+79990000000'},consents:{personal:true}};
 const config={...valid(),networkId:'1',machineActorId:'1',version:'v'};const tx={networkId:'1'};
 await assert.rejects(publicGiftWheel(tx,actor,r,{loadConfig:async()=>({...config,enabled:false})}),code('GIFT_DISABLED'));
 await assert.rejects(publicGiftWheel(tx,actor,r,{loadConfig:async()=>({...config,version:'new'})}),code('GIFT_CONFIG_CHANGED'));
 await assert.rejects(publicGiftWheel(tx,{...actor,id:'9'},r,{loadConfig:async()=>config}),code('PUBLIC_ACTOR_FORBIDDEN'));
});
test('status requires exact revision, valid progression and unexpired gift',async()=>{
 const row={code:'A'.repeat(32),state:'issued',revision:1,expires_at:new Date(Date.now()+60000)};const events=[];const tx={networkId:'1',get:async()=>({module:'leads',recordID:'2',network_id:'1'}),query:async sql=>sql.startsWith('SELECT')?{rows:[row]}:(events.push(sql),{rows:[]}),audit:async(...args)=>events.push(args)};
 const req={networkId:'1',mode:'gift_wheel_status',leadId:'2',giftCode:row.code,giftState:'confirmed',expectedGiftRevision:1};
 await assert.rejects(giftWheelStatus(tx,actor,{...req,expectedGiftRevision:2}),code('REVISION_CONFLICT'));await assert.rejects(giftWheelStatus(tx,actor,{...req,giftState:'used'}),code('GIFT_STATE_INVALID'));
 row.expires_at=new Date(Date.now()-1000);await assert.rejects(giftWheelStatus(tx,actor,req),code('GIFT_EXPIRED'));row.expires_at=new Date(Date.now()+60000);
 assert.equal((await giftWheelStatus(tx,actor,req)).gift.revision,2);assert.equal(events.length,2);
});
test('lookup by code hides gifts outside lead scope',async()=>{
 const restricted={...actor,superuser:false,access:{readableModules:['leads']},branches:[],roles:[]};
 const tx={networkId:'1',query:async()=>({rows:[{lead_id:'2'}]}),get:async()=>({module:'leads',recordID:'2',network_id:'9'})};
 assert.deepEqual(await readGifts(tx,restricted,{code:'A'.repeat(32)}),{gifts:[]});
});
