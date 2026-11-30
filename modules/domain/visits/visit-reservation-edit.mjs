import {requireThat} from '../errors.mjs';

/** Plan under the old/new exclusion locks, then apply after the owner updates the visit. */
export async function prepareVisitReservationEdit(tx,before,next,resourceIds,{availability,releaseReservations,reserve}) {
 await tx.lock(`visit-day-integrity:${tx.networkId}`);
 const rows=await tx.list('reservations',{where:{visit_id:before.recordID},limit:1001});
 requireThat(rows.length<=1000,'VISIT_RESERVATIONS_LIMIT','Брони записи требуют сверки',409);
 const active=rows.filter(row=>row.state!=='released');
 const resources=[...new Set(resourceIds)].sort();
 const keys=[...new Set([
  before.employee_id&&`employee:${before.employee_id}`,`employee:${next.employee_id}`,
  before.resource_id&&`resource:${before.resource_id}`,...resources.map(id=>`resource:${id}`),
  ...active.map(row=>row.employee_id?`employee:${row.employee_id}`:`resource:${row.resource_id}`),
 ].filter(Boolean))].sort();
 for(const key of keys)await tx.lock(`slot:${tx.networkId}:${key}`);
 for(const row of active){
  requireThat(['held','confirmed'].includes(row.state)&&row.branch_id===before.branch_id&&Boolean(row.employee_id)!==Boolean(row.resource_id),'VISIT_RESERVATIONS_INVALID','Брони записи требуют сверки',409);
 }
 const ensureLiveHolds=()=>{for(const row of active)if(row.state==='held')requireThat(Number.isFinite(Date.parse(row.hold_expires_at))&&Date.parse(row.hold_expires_at)>Date.now(),'HOLD_EXPIRED','Временная бронь истекла',409);};
 ensureLiveHolds();
 const employeeRows=active.filter(row=>row.employee_id);
 requireThat(employeeRows.length<=1&&(!employeeRows.length||employeeRows[0].employee_id===before.employee_id),'VISIT_RESERVATIONS_INVALID','Бронь сотрудника требует сверки',409);
 const employee=employeeRows[0];
 const byResource=new Map();
 for(const row of active.filter(row=>row.resource_id)){
  requireThat(!byResource.has(row.resource_id),'VISIT_RESERVATIONS_INVALID','Бронь аппарата требует сверки',409);
  byResource.set(row.resource_id,row);
 }
 await availability(tx,next.branch_id,next.employee_id,resources,next.starts_at,next.ends_at,{excludeVisitId:before.recordID});
 if(!employee||!before.employee_id||!before.starts_at||!before.ends_at)
  return async updated=>{
   ensureLiveHolds();
   await releaseReservations(tx,before.recordID);
   await reserve(tx,updated,{confirmation_required:false},resources);
  };
 return async updated=>{
  ensureLiveHolds();
  // Remove the old exclusion ranges before inserting the complete changed set.
  // A later conflict rolls back deletions, line edits and the visit revision together.
  for(const row of active)await tx.query('DELETE FROM epilaniya_slot_locks WHERE reservation_id=$1',[row.recordID]);
  const retained=[];
  const save=async(row,fields)=>{
   const reservation=await tx.update('reservations',row.recordID,{branch_id:updated.branch_id,starts_at:updated.starts_at,ends_at:updated.ends_at,...fields},{expectedRevision:row.revision,audit:true});
   retained.push(reservation);
  };
  await save(employee,{employee_id:updated.employee_id,resource_id:null});
  for(const [resourceId,row] of byResource){
   if(resources.includes(resourceId))await save(row,{employee_id:null,resource_id:resourceId});
   else await tx.update('reservations',row.recordID,{state:'released'},{expectedRevision:row.revision,audit:true});
  }
  for(const resourceId of resources.filter(id=>!byResource.has(id)))retained.push(await tx.create('reservations',{visit_id:updated.recordID,branch_id:updated.branch_id,resource_id:resourceId,starts_at:updated.starts_at,ends_at:updated.ends_at,state:employee.state,hold_expires_at:employee.hold_expires_at??null,operation_id:tx.operationId},{audit:true}));
  retained.sort((a,b)=>(a.employee_id?`employee:${a.employee_id}`:`resource:${a.resource_id}`).localeCompare(b.employee_id?`employee:${b.employee_id}`:`resource:${b.resource_id}`));
  for(const row of retained)await tx.query('INSERT INTO epilaniya_slot_locks(reservation_id,network_id,branch_id,resource_key,starts_at,ends_at,hold_expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)',[row.recordID,tx.networkId,updated.branch_id,row.employee_id?`employee:${row.employee_id}`:`resource:${row.resource_id}`,updated.starts_at,updated.ends_at,row.hold_expires_at??null]);
 };
}
