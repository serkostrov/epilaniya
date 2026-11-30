import assert from 'node:assert/strict';
import test from 'node:test';
import {setWorkInterval} from '../../modules/domain/visits/booking.mjs';

const actor={networkId:'1',superuser:true,branches:['10']};
const request={branchId:'10',employeeId:'20',kind:'work',startsAt:'2026-09-27T21:00:00Z',endsAt:'2026-09-28T21:00:00Z'};
function fixture({assignment={},old=null,busyTarget=null}={}){
 const locks=[],writes=[],queries=[];
 const tx={networkId:'1',
  async lock(key){locks.push(key);},
  async get(handle,id){
   if(handle==='employees')return{recordID:id,status:'active'};
   if(handle==='branches')return{recordID:id,timezone:'Europe/Volgograd'};
   if(handle==='resources')return{recordID:id,branch_id:'10'};
   if(handle==='work_intervals'&&old)return old;
   throw new Error(`Unexpected get ${handle}`);
  },
  async list(handle,options){
   assert.equal(handle,'employee_branches');
   assert.deepEqual(options.where,{employee_id:'20',branch_id:'10',active:'true'});
   return[{valid_from:'2026-09-28',valid_to:'2026-09-28',can_receive_visits:false,...assignment}];
  },
  async query(sql,args){queries.push({sql,args});return{rowCount:args[1]===busyTarget?1:0,rows:[]};},
  async create(handle,data){writes.push({handle,data});return{recordID:'30',...data};},
  async update(handle,id,data,options){writes.push({handle,id,data,options});return{recordID:id,...data};},
 };
 return{tx,locks,writes,queries};
}
test('schedule uses branch dates and permits shifts for employees who do not receive clients',async()=>{
 const f=fixture();
 const result=await setWorkInterval(f.tx,actor,request);
 assert.equal(result.interval.employee_id,'20');
 assert.equal(result.interval.resource_id,null);
 assert.equal(f.writes.length,1);
});
test('schedule rejects an interval crossing beyond employee assignment',async()=>{
 const f=fixture();
 await assert.rejects(setWorkInterval(f.tx,actor,{...request,endsAt:'2026-09-28T21:01:00Z'}),{code:'EMPLOYEE_BRANCH_FORBIDDEN'});
 assert.equal(f.writes.length,0);
});
test('editing cannot move an interval to another employee',async()=>{
 const old={recordID:'30',revision:2,network_id:'1',branch_id:'10',employee_id:'19',kind:'work',starts_at:request.startsAt,ends_at:request.endsAt};
 const f=fixture({old,busyTarget:'employee:19'});
 await assert.rejects(setWorkInterval(f.tx,actor,{...request,intervalId:'30',expectedRevision:2}),{code:'INTERVAL_TARGET_MISMATCH'});
 assert.deepEqual(f.locks,[]);assert.deepEqual(f.queries,[]);assert.deepEqual(f.writes,[]);
});
test('editing cannot change an employee interval to a resource',async()=>{
 const old={recordID:'30',revision:2,network_id:'1',branch_id:'10',employee_id:'19',kind:'work',starts_at:request.startsAt,ends_at:request.endsAt};
 const f=fixture({old});
 await assert.rejects(setWorkInterval(f.tx,actor,{...request,employeeId:undefined,resourceId:'40',intervalId:'30',expectedRevision:2}),{code:'INTERVAL_TARGET_MISMATCH'});
 assert.deepEqual(f.locks,[]);assert.deepEqual(f.queries,[]);assert.deepEqual(f.writes,[]);
});
test('shortening the same employee interval checks bookings before a write',async()=>{
 const old={recordID:'30',revision:2,network_id:'1',branch_id:'10',employee_id:'20',kind:'work',starts_at:request.startsAt,ends_at:request.endsAt};
 const f=fixture({old,busyTarget:'employee:20'});
 f.tx.registry={namespaceID:'70'};f.tx.module=handle=>({moduleID:handle==='visits'?'71':'72',table:'test_rows'});
 await assert.rejects(setWorkInterval(f.tx,actor,{...request,endsAt:'2026-09-28T20:00:00Z',intervalId:'30',expectedRevision:2}),{code:'INTERVAL_HAS_BOOKINGS'});
 assert.deepEqual(f.locks,['visit-day-integrity:1','slot:1:employee:20']);assert.deepEqual(f.writes,[]);
});
test('edit requires a revision and cannot move an interval from a forbidden branch',async()=>{
 const old={recordID:'30',network_id:'1',branch_id:'10',employee_id:'20',starts_at:request.startsAt,ends_at:request.endsAt};
 const f=fixture({old});
 await assert.rejects(setWorkInterval(f.tx,actor,{...request,intervalId:'30'}),{code:'REVISION_REQUIRED'});
 assert.equal(f.writes.length,0);
 const g=fixture({old:{...old,branch_id:'11'}});
 const restricted={networkId:'1',branches:['10'],access:{operations:['work_interval']}};
 await assert.rejects(setWorkInterval(g.tx,restricted,{...request,intervalId:'30',expectedRevision:2}),{code:'BRANCH_FORBIDDEN'});
 assert.equal(g.writes.length,0);
});
