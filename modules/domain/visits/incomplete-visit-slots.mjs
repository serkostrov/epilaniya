import {requireThat} from '../errors.mjs';
import {localDateInZone} from '../access/auth.mjs';
import {decode,identifier} from '../store.mjs';

export function incompleteVisitBlocks(visit,state,{branchId,employeeId,resourceIds=[],from,to,timeZone,excludeVisitId}){
 if(excludeVisitId&&visit.recordID===excludeVisitId||!state?.occupies_slot)return false;
 if(visit.employee_id&&visit.ends_at)return false;
 const sameEmployee=visit.employee_id&&visit.employee_id===employeeId;
 const sameResource=[visit.resource_id,...(visit.itemResourceIds??[])].some(id=>id&&resourceIds.includes(id));
 if(!sameEmployee&&!sameResource)return false;
 if(visit.ends_at)return visit.starts_at<to&&visit.ends_at>from;
 const day=localDateInZone(timeZone,new Date(visit.starts_at));
 const startDay=localDateInZone(timeZone,new Date(from));
 const endDay=localDateInZone(timeZone,new Date(Date.parse(to)-1));
 return day>=startDay&&day<=endDay;
}

/** Shared by availability and booking: never substitute an invented end time. */
export async function incompleteVisitSnapshot(tx,{branchId,employeeIds=[],resourceIds=[],from,to}){
 const branch=await tx.get('branches',branchId);
 let visits;
 if(tx.query&&tx.module){
  const module=tx.module('visits');
  const itemModule=tx.module('visit_items');
  const itemResourceWhere=`i.rel_module=$9 AND i.rel_namespace=$2 AND i.deleted_at IS NULL
    AND i."values"->'network_id'->>0=$3 AND i."values"->'visit_id'->>0=v.id::text
    AND i."values"->'resource_id'->>0=ANY($8::text[])`;
  const itemResources=`SELECT DISTINCT i."values"->'resource_id'->>0 FROM ${identifier(itemModule.table)} i WHERE ${itemResourceWhere}`;
  const value=field=>`v."values"->'${field}'->>0`;
  // At most two days around the request are needed for all IANA UTC offsets.
  // The final date comparison below uses the chosen branch's actual timezone.
  const lower=new Date(Date.parse(from)-2*86400000).toISOString();
  const upper=new Date(Date.parse(to)+2*86400000).toISOString();
  const result=await tx.query(`SELECT v.*, ARRAY(${itemResources}) AS incomplete_item_resource_ids FROM ${identifier(module.table)} v WHERE v.rel_module=$1 AND v.rel_namespace=$2 AND v.deleted_at IS NULL
   AND ${value('network_id')}=$3 AND (${value('starts_at')})::timestamptz >= $4::timestamptz AND (${value('starts_at')})::timestamptz < $5::timestamptz
   AND (NULLIF(${value('ends_at')},'') IS NULL OR NULLIF(${value('employee_id')},'') IS NULL)
   AND (${value('branch_id')}=$6 OR ${value('employee_id')}=ANY($7::text[]) OR ${value('resource_id')}=ANY($8::text[]) OR EXISTS (${itemResources})) LIMIT 10001`,
  [String(module.moduleID),String(tx.registry.namespaceID),tx.networkId,lower,upper,branchId,employeeIds,resourceIds,String(itemModule.moduleID)]);
  visits=result.rows.map(row=>({...decode('visits',row),itemResourceIds:row.incomplete_item_resource_ids??[]}));
 }else {
  visits=await tx.list('visits',{limit:100000});
  const items=resourceIds.length?await tx.list('visit_items',{limit:100001}):[];
  requireThat(items.length<=100000,'VISIT_SCHEDULE_LIMIT','Слишком много позиций для проверки расписания',503);
  const byVisit=new Map();
  for(const item of items)if(item.resource_id&&resourceIds.includes(item.resource_id)){
   const ids=byVisit.get(item.visit_id)??[];ids.push(item.resource_id);byVisit.set(item.visit_id,ids);
  }
  visits=visits.map(visit=>({...visit,itemResourceIds:byVisit.get(visit.recordID)??[]}));
 }
 requireThat(visits.length<=10000,'VISIT_SCHEDULE_LIMIT','Слишком много записей для проверки расписания',503);
 const states=new Map((await tx.list('lifecycle_states',{where:{entity_kind:'visit'},limit:1000})).map(state=>[state.recordID,state]));
 requireThat(visits.every(visit=>states.has(visit.state_id)),'VISIT_STATE_UNAVAILABLE','Не удалось проверить состояние записи',503);
 const timeZones=new Map([[branchId,branch.timezone]]);
 for(const id of new Set(visits.map(visit=>visit.branch_id)))if(!timeZones.has(id))timeZones.set(id,(await tx.get('branches',id)).timezone);
 return{visits,states,timeZone:branch.timezone,timeZones};
}

export async function incompleteVisits(tx,request){
 const {visits,states,timeZones}=await incompleteVisitSnapshot(tx,{...request,employeeIds:[request.employeeId].filter(Boolean)});
 return visits.filter(visit=>incompleteVisitBlocks(visit,states.get(visit.state_id),{...request,timeZone:timeZones.get(visit.branch_id)}));
}

export async function requireCompleteVisitSlots(tx,request){
 const unresolved=await incompleteVisits(tx,request);
 requireThat(unresolved.length===0,'VISIT_TIME_REQUIRES_REVIEW','Уточните сотрудника и время окончания существующей записи на этот день',409,
  {visitIds:unresolved.filter(visit=>visit.branch_id===request.branchId).slice(0,20).map(visit=>visit.recordID)});
}
