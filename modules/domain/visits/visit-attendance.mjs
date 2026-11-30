import {postClientBonusExpiries} from '../finance/bonus-expiry.mjs';
import {requireThat} from '../errors.mjs';
import {requireRecord} from '../access/auth.mjs';
import {lockVisitClient} from './visit-client-lock.mjs';
import {refreshMetrics} from '../crm/clients.mjs';
import {safeVisitAutomationChanged} from '../crm/lead-automation-owners.mjs';

export const ATTENDANCE_CODES = Object.freeze(['booked','arrived','no_show','confirmed']);

/** Attendance is an operator observation; delivery and accounting remain explicit facts. */
export async function changeVisitAttendance(tx,actor,r,{availability,releaseReservations,reserve}) {
 requireThat(Number.isSafeInteger(r.expectedRevision)&&r.expectedRevision>0,'REVISION_REQUIRED','Обновите запись перед изменением статуса',409);
 await tx.lock(`visit-day-integrity:${tx.networkId}`);
 const visit=await lockVisitClient(tx,actor,r.visitId);
 requireRecord(actor,visit);
 requireThat(visit.revision===r.expectedRevision,'REVISION_CONFLICT','Запись уже изменена; обновите данные',409);
 if(!actor.superuser&&actor.access?.ownEmployeeOnly&&!actor.access?.allEmployees)
  requireThat(actor.employeeId===visit.employee_id,'EMPLOYEE_FORBIDDEN','Доступна только своя запись',403);
 const target=await tx.get('lifecycle_states',r.stateId);
 requireThat(target.active===true&&target.entity_kind==='visit'&&ATTENDANCE_CODES.includes(target.code),'INVALID_ATTENDANCE_STATE','Выберите статус записи',422);
 if(target.recordID===visit.state_id)return{visit,deliveries:[]};
 const before=await tx.get('lifecycle_states',visit.state_id);
 // Re-opening a released interval is checked under the same exclusion locks.
 if(target.code!=='no_show') {
  const items=await tx.list('visit_items',{where:{visit_id:visit.recordID},limit:1001});
  const resources=[...new Set([visit.resource_id,...items.map(item=>item.resource_id)].filter(Boolean))];
  requireThat(items.length<=1000,'VISIT_ITEMS_LIMIT','Состав записи требует сверки',409);
  if(visit.employee_id&&visit.starts_at&&visit.ends_at) {
   const reservations=await tx.list('reservations',{where:{visit_id:visit.recordID},limit:1001});
   requireThat(reservations.length<=1000,'VISIT_RESERVATIONS_LIMIT','Брони записи требуют сверки',409);
   const keys=[`employee:${visit.employee_id}`,...resources.map(id=>`resource:${id}`)].sort();
   const retained=ATTENDANCE_CODES.includes(before.code)&&before.code!=='no_show'&&keys.every(key=>{
    const[kind,id]=key.split(':');
    return reservations.some(reservation=>reservation.state!=='released'&&reservation.branch_id===visit.branch_id&&reservation[kind+'_id']===id&&reservation.starts_at===visit.starts_at&&reservation.ends_at===visit.ends_at);
   });
   // An observation keeps an existing accepted slot and its original hold.
   // Only a missing/released slot enters the actual availability/exclusion path.
   if(!retained){
    for(const key of keys)await tx.lock(`slot:${tx.networkId}:${key}`);
    await availability(tx,visit.branch_id,visit.employee_id,resources,visit.starts_at,visit.ends_at,{excludeVisitId:visit.recordID});
    await releaseReservations(tx,visit.recordID);
    await reserve(tx,visit,{confirmation_required:false},resources);
   }
  } else requireThat(visit.source_legacy_visit_id,'VISIT_DETAILS_REQUIRED','Уточните время и сотрудника записи',409);
 } else await releaseReservations(tx,visit.recordID);
 const updated=await tx.update('visits',visit.recordID,{state_id:target.recordID,cancel_reason:null},{expectedRevision:r.expectedRevision,audit:true});
 await tx.audit('visits',visit.recordID,'attendance',visit,updated,`Статус записи: ${target.code}`);
 if(target.counts_as_attended)await postClientBonusExpiries(tx,actor,updated);
 if(visit.client_id)await refreshMetrics(tx,actor,{clientId:visit.client_id});
 const automation=await safeVisitAutomationChanged(tx,actor,updated,'state',{before:visit});
 return{visit:updated,deliveries:[],automation,attendance:true};
}
