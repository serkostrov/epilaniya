import assert from 'node:assert/strict';
import test from 'node:test';
import {availability} from '../../modules/domain/visits/booking.mjs';

function bookingState(timezone,assignment,start,end){
 const rows={
  visits:[],lifecycle_states:[],
  employee_branches:[{employee_id:'20',branch_id:'10',active:true,can_receive_visits:true,...assignment}],
  work_intervals:[{employee_id:'20',branch_id:'10',kind:'work',starts_at:start,ends_at:end}],
 };
 return{
  networkId:'1',
  async lock(){},
  async get(handle,id){
   if(handle==='employees'&&id==='20')return{status:'active'};
   if(handle==='branches'&&id==='10')return{timezone};
   throw new Error(`Unexpected get ${handle}/${id}`);
  },
  async list(handle){
   if(Object.hasOwn(rows,handle))return rows[handle];
   throw new Error(`Unexpected list ${handle}`);
  },
 };
}

async function check(timezone,assignment,start,allowed){
 const end=new Date(Date.parse(start)+15*60_000).toISOString();
 const tx=bookingState(timezone,assignment,start,end);
 const attempt=availability(tx,'10','20',[],start,end);
 if(allowed)await assert.doesNotReject(attempt);
 else await assert.rejects(attempt,{code:'EMPLOYEE_BRANCH_FORBIDDEN'});
}

test('visit uses the branch civil date when a Volgograd assignment begins before UTC midnight',async()=>{
 const assignment={valid_from:'2026-09-28',valid_to:'2026-09-28'};
 await check('Europe/Volgograd',assignment,'2026-09-27T20:30:00.000Z',false);
 await check('Europe/Volgograd',assignment,'2026-09-27T21:30:00.000Z',true);
});

test('visit uses the branch civil date when a Los Angeles assignment ends after UTC midnight',async()=>{
 const assignment={valid_from:'2026-09-27',valid_to:'2026-09-27'};
 await check('America/Los_Angeles',assignment,'2026-09-28T01:30:00.000Z',true);
 await check('America/Los_Angeles',assignment,'2026-09-28T07:30:00.000Z',false);
});
