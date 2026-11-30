import assert from 'node:assert/strict';
import test from 'node:test';
import {createVisitCore} from '../../modules/domain/visits/booking.mjs';

function fixture(leadPatch={}){
 const events=[];
 const actor={id:'7',networkId:'1',branches:['10','11'],superuser:false,access:{allBranches:false}};
 const request={networkId:'1',branchId:'10',clientId:'20',leadId:'30',policyId:'40'};
 const lead={recordID:'30',network_id:'1',branch_id:'10',client_id:'20',...leadPatch};
 const tx={networkId:'1',async lock(key){events.push({lock:key});},async get(module,id,options){
  events.push({module,id,options});
  if(module==='clients')return{recordID:id,network_id:'1',active:true};
  if(module==='leads')return lead;
  throw Object.assign(new Error('Policy lookup reached'),{code:'POLICY_SENTINEL'});
 },async list(){throw Object.assign(new Error('Policy lookup reached'),{code:'POLICY_SENTINEL'});},async create(){assert.fail('Invalid lead must not create records');}};
 return{tx,actor,request,events};
}

for(const [name,patch,code]of [
 ['another client',{client_id:'21'},'VISIT_LEAD_MISMATCH'],
 ['inaccessible branch',{branch_id:'12'},'BRANCH_FORBIDDEN'],
 ['another network',{network_id:'2'},'NETWORK_FORBIDDEN'],
])test(`staff booking rejects a linked lead from ${name} before creating a visit`,async()=>{
 const f=fixture(patch);
 await assert.rejects(()=>createVisitCore(f.tx,f.actor,f.request),{code});
 assert.ok(!f.events.some(event=>event.module==='booking_policies'));
});

for(const [name,branchId] of [['same branch','10'],['another accessible branch','11'],['no branch',null]]){
 test(`booking accepts the client's lead with ${name} and locks it before policy lookup`,async()=>{
  const f=fixture({branch_id:branchId});
  await assert.rejects(()=>createVisitCore(f.tx,f.actor,f.request),{code:'POLICY_SENTINEL'});
  const clientLock=f.events.findIndex(event=>event.lock==='client:1:20');
  const leadRead=f.events.findIndex(event=>event.module==='leads');
  assert.ok(clientLock>=0&&clientLock<leadRead);
  assert.equal(f.events[leadRead].options.lock,'share');
 });
}
