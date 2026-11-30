/** Independently read the command outcomes and real occupancy used by booking. */
import fs from 'node:fs';
import path from 'node:path';
import {Database} from '../../../modules/domain/store.mjs';
const [planPath,output]=process.argv.slice(2);
if(!planPath||!output)throw Error('Supply reviewed plan and private output');
const plan=JSON.parse(fs.readFileSync(planPath));const db=new Database();
try{
const result=await db.transaction(async tx=>{
 await tx.query('SET TRANSACTION READ ONLY');
 const visits=await tx.list('visits',{limit:100000});
 const selected=visits.filter(v=>v.starts_at>='2026-09-28T21:00:00.000Z');
 const states=new Map((await tx.list('lifecycle_states',{limit:1000})).map(s=>[s.recordID,s]));
 const rows=[];
 for(const c of plan.commands){
  const v=selected.find(v=>v.recordID===c.request.visitId);if(!v)throw Error('Missing selected visit');
  const receipts=(await tx.query('SELECT status,response FROM epilaniya_command_receipts WHERE network_id=$1 AND operation_key=$2',[plan.networkId,c.operationKey])).rows;
  if(receipts.length!==1)throw Error('Expected one receipt');
  const ok=receipts[0].response?.ok===true;
  if(ok)for(const [input,field] of [['endsAt','ends_at'],['employeeId','employee_id']])if(Object.hasOwn(c.request.patch,input)&&v[field]!==c.request.patch[input])throw Error('Field mismatch');
  const reservations=await tx.list('reservations',{where:{visit_id:v.recordID},limit:1000});
  const locks=(await tx.query('SELECT resource_key,starts_at,ends_at FROM epilaniya_slot_locks WHERE network_id=$1 AND reservation_id=ANY($2::bigint[])',[plan.networkId,reservations.map(r=>r.recordID)])).rows;
  const mustLock=states.get(v.state_id)?.occupies_slot===true&&v.employee_id&&v.ends_at;
  if(mustLock&&!locks.some(l=>l.resource_key==='employee:'+v.employee_id&&new Date(l.starts_at).toISOString()===v.starts_at&&new Date(l.ends_at).toISOString()===v.ends_at))throw Error('Missing employee occupancy lock');
  rows.push({visitId:v.recordID,applied:ok,code:receipts[0].response?.error?.code??null,filledEnd:ok&&Object.hasOwn(c.request.patch,'endsAt'),filledEmployee:ok&&Object.hasOwn(c.request.patch,'employeeId'),locks:locks.length,requiresLock:!!mustLock});
 }
 const employee=await tx.get('employees','8000000000000168782');
 const assignments=await tx.list('employee_branches',{where:{employee_id:employee.recordID},limit:1000});
 const shifts=await tx.list('work_intervals',{where:{employee_id:employee.recordID},limit:1000});
 return{capturedAt:new Date().toISOString(),networkId:plan.networkId,summary:{selectedVisits:selected.length,hasEnd:selected.filter(v=>v.ends_at).length,missingEnd:selected.filter(v=>!v.ends_at).length,missingEmployee:selected.filter(v=>!v.employee_id).length,applied:rows.filter(r=>r.applied).length,rejected:rows.filter(r=>!r.applied).length,filledEnds:rows.filter(r=>r.filledEnd).length,filledEmployees:rows.filter(r=>r.filledEmployee).length,occupancyVerified:rows.filter(r=>r.requiresLock).length},operations:rows,daria:{employee,assignments,shifts}};
},{networkId:plan.networkId,isolation:'repeatable read'});
fs.mkdirSync(path.dirname(output),{recursive:true,mode:0o700});fs.writeFileSync(output,JSON.stringify(result),{mode:0o600});console.log(JSON.stringify({capturedAt:result.capturedAt,...result.summary,daria:{assignments:result.daria.assignments.map(a=>({recordID:a.recordID,canReceive:a.can_receive_visits,online:a.online_available,active:a.active})),shifts:result.daria.shifts.length}}));
}finally{await db.close();}
