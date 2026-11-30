import test from 'node:test';
import assert from 'node:assert/strict';
import {selectAutomaticResources} from '../../modules/domain/visits/automatic-resources.mjs';

const start='2026-10-10T10:00:00.000Z',end='2026-10-10T11:00:00.000Z';
function fixture({resources,intervals,locks=[],visits=[],visitItems=[]}={}){
 resources??=[{recordID:'2',branch_id:'10',active:true,type_id:'20'},{recordID:'1',branch_id:'10',active:true,type_id:'20'}];
 intervals??=resources.map(r=>({resource_id:r.recordID,kind:'work',starts_at:'2026-10-10T09:00:00.000Z',ends_at:'2026-10-10T12:00:00.000Z'}));
 return {networkId:'1',async get(handle,id){assert.equal(handle,'branches');return {recordID:id,timezone:'UTC'};},async list(handle,{where={}}={}){
  if(handle==='resources')return resources.filter(r=>r.branch_id===where.branch_id&&r.active);
  if(handle==='work_intervals')return intervals;
  if(handle==='visits')return visits;
  if(handle==='visit_items')return visitItems;
  if(handle==='lifecycle_states')return [{recordID:'s',occupies_slot:true}];
  throw Error(handle);
 },async query(sql,args){assert.match(sql,/hold_expires_at>now\(\)/);return {rows:locks.filter(l=>args[1].includes(l.resource_key)&&!l.expired)};}};
}
const select=(tx,types=['20'],extra={})=>{const items=[{resourceTypes:types}];return selectAutomaticResources(tx,{branchId:'10',start,end,items,...extra}).then(()=>items[0].resource_id);};

test('selects the first matching active branch resource deterministically and reuses it across items',async()=>{
 const tx=fixture(),items=[{resourceTypes:['20']},{resourceTypes:['20']}];
 await selectAutomaticResources(tx,{branchId:'10',start,end,items});
 assert.deepEqual(items.map(i=>i.resource_id),['1','1']);
});
test('skips busy apparatus, ignores expired holds and reports all busy',async()=>{
 assert.equal(await select(fixture({locks:[{resource_key:'resource:1'}]})),'2');
 assert.equal(await select(fixture({locks:[{resource_key:'resource:1',expired:true}]})),'1');
 await assert.rejects(select(fixture({locks:[{resource_key:'resource:1'},{resource_key:'resource:2'}]})),{code:'RESOURCE_UNAVAILABLE',status:409});
});
test('excludes wrong type, branch, inactive, missing work coverage and breaks',async()=>{
 const resources=[{recordID:'1',branch_id:'11',active:true,type_id:'20'},{recordID:'2',branch_id:'10',active:true,type_id:'21'},{recordID:'3',branch_id:'10',active:false,type_id:'20'},{recordID:'4',branch_id:'10',active:true,type_id:'20'}];
 await assert.rejects(select(fixture({resources,intervals:[]})),{code:'RESOURCE_UNAVAILABLE'});
 const intervals=[{resource_id:'4',kind:'work',starts_at:start,ends_at:end},{resource_id:'4',kind:'break',starts_at:start,ends_at:end}];
 await assert.rejects(select(fixture({resources,intervals})),{code:'RESOURCE_UNAVAILABLE'});
 intervals[1].kind='online_block';
 assert.equal(await select(fixture({resources,intervals})),'4');
 await assert.rejects(select(fixture({resources,intervals}),['20'],{online:true}),{code:'RESOURCE_UNAVAILABLE'});
});
test('incomplete occupying visits block their resource, including item resources',async()=>{
 const visits=[{recordID:'50',branch_id:'10',state_id:'s',starts_at:start,resource_id:'1'}];
 assert.equal(await select(fixture({visits})),'2');
 const visitItems=[{visit_id:'50',resource_id:'2'}];
 await assert.rejects(select(fixture({visits,visitItems})),{code:'RESOURCE_UNAVAILABLE'});
});
test('explicit resources are left untouched',async()=>{
 const items=[{resource_id:'9'}];await selectAutomaticResources(fixture(),{branchId:'10',start,end,items});
 assert.equal(items[0].resource_id,'9');
});

test('createVisitCore persists automatic and explicit item resources and rejects unavailable resources before writes',async()=>{
 const {createVisitCore}=await import('../../modules/domain/visits/booking.mjs');
 async function run({explicit,locked=false}={}){
  const tx=fixture({resources:[{recordID:'1',branch_id:'10',active:true,type_id:'20'}],locks:locked?[{resource_key:'resource:1'}]:[]});
  const baseGet=tx.get,baseList=tx.list,created=[];
  tx.lock=async()=>{};
  tx.get=async(handle,id)=>({
   clients:{recordID:'20',network_id:'1',active:true},
   leads:{recordID:'30',network_id:'1',branch_id:'10',client_id:'20'},
   booking_policies:{recordID:'40',publication_state:'published',effective_from:'2020-01-01',minimum_notice_minutes:'0',booking_horizon_days:'10000',slot_step_minutes:'30',sum_service_duration_default:true},
   branches:{recordID:'10',active:true,timezone:'UTC'},
   services:{recordID:'60',active:true,requires_resource:true,resource_type_ids:['20'],base_price_minor:'100',duration_minutes:'60'},
   resources:{recordID:'1',branch_id:'10',active:true,type_id:'20'},
   employees:{recordID:'70',status:'active'},
  }[handle]??await baseGet(handle,id));
  tx.list=async(handle,options)=>{
   if(handle==='employee_services')return [{service_id:'60'}];
   if(handle==='service_offers')return [{price_minor:'100',duration_minutes:'60'}];
   if(handle==='employee_branches')return [{can_receive_visits:true,valid_from:'2020-01-01'}];
   if(handle==='work_intervals')return [{resource_id:'1',kind:'work',starts_at:'2020-01-01T00:00:00.000Z',ends_at:'2020-01-01T23:59:00.000Z'},{employee_id:'70',kind:'work',starts_at:'2020-01-01T00:00:00.000Z',ends_at:'2020-01-01T23:59:00.000Z'}];
   if(handle==='lifecycle_states'&&options?.where?.is_initial)return [{recordID:'80',occupies_slot:false}];
   return baseList(handle,options);
  };
  tx.create=async(handle,data)=>{created.push({handle,data});return {...data,recordID:String(100+created.length)};};
  const actor={id:'7',networkId:'1',branches:['10'],superuser:false,access:{allBranches:false}};
  const request={networkId:'1',branchId:'10',clientId:'20',leadId:'30',policyId:'40',employeeId:'70',startsAt:'2020-01-01T10:00:00.000Z',items:[{serviceId:'60',...(explicit?{resourceId:explicit}:{})}]};
  return {created,execute:()=>createVisitCore(tx,actor,request)};
 }
 for(const explicit of [undefined,'1']){
  const f=await run({explicit});const result=await f.execute();assert.equal(result.items[0].resource_id,'1');
 }
 const f=await run({locked:true});await assert.rejects(f.execute(),{code:'RESOURCE_UNAVAILABLE'});assert.deepEqual(f.created,[]);
});

test('fails closed when resource enumeration reaches its bound',async()=>{
 const resources=Array.from({length:1000},(_,i)=>({recordID:String(i+1),branch_id:'10',active:true,type_id:'20'}));
 await assert.rejects(select(fixture({resources,intervals:[]})),{code:'RESOURCE_SCHEDULE_LIMIT',status:503});
});
