import {requireThat} from '../errors.mjs';
import {incompleteVisitBlocks,incompleteVisitSnapshot} from './incomplete-visit-slots.mjs';

const RESOURCE_LIMIT=1000;
const LIMIT=100000;
const overlaps=(a,b,c,d)=>a<d&&b>c;

// Called under the visit-day-integrity transaction lock, before availability/reserve.
export async function selectAutomaticResources(tx,{branchId,start,end,online=false,items}){
 const pending=items.filter(item=>item.resourceTypes);
 if(!pending.length)return;
 const resources=await tx.list('resources',{where:{branch_id:branchId,active:'true'},limit:RESOURCE_LIMIT});
 requireThat(resources.length<RESOURCE_LIMIT,'RESOURCE_SCHEDULE_LIMIT','Слишком много аппаратов для проверки расписания',503);
 const eligible=resources.filter(resource=>pending.some(item=>item.resourceTypes.includes(resource.type_id)));
 eligible.sort((a,b)=>BigInt(a.recordID)<BigInt(b.recordID)?-1:BigInt(a.recordID)>BigInt(b.recordID)?1:0);
 const ids=eligible.map(resource=>resource.recordID);
 const intervals=ids.length?await tx.list('work_intervals',{where:{branch_id:branchId},limit:LIMIT}):[];
 requireThat(intervals.length<LIMIT,'RESOURCE_SCHEDULE_LIMIT','Слишком много интервалов для проверки расписания',503);
 const snapshot=ids.length?await incompleteVisitSnapshot(tx,{branchId,resourceIds:ids,from:start,to:end}):null;
 const locks=ids.length?(await tx.query(`SELECT DISTINCT resource_key FROM epilaniya_slot_locks
  WHERE network_id=$1 AND resource_key=ANY($2::text[]) AND starts_at<$4 AND ends_at>$3
  AND (hold_expires_at IS NULL OR hold_expires_at>now()) LIMIT 100001`,
 [tx.networkId,ids.map(id=>`resource:${id}`),start,end])).rows:[];
 requireThat(locks.length<=LIMIT,'RESOURCE_SCHEDULE_LIMIT','Слишком много броней для проверки расписания',503);
 const busy=new Set(locks.map(row=>row.resource_key));
 const intervalsByResource=new Map();
 for(const interval of intervals){if(interval.resource_id){const list=intervalsByResource.get(interval.resource_id)??[];list.push(interval);intervalsByResource.set(interval.resource_id,list);}}
 const blocked=new Set();
 for(const visit of snapshot?.visits??[])for(const id of new Set([visit.resource_id,...(visit.itemResourceIds??[])].filter(Boolean))){
  if(incompleteVisitBlocks(visit,snapshot.states.get(visit.state_id),{branchId,resourceIds:[id],from:start,to:end,timeZone:snapshot.timeZones.get(visit.branch_id)}))blocked.add(id);
 }
 const free=eligible.filter(resource=>{
  const relevant=intervalsByResource.get(resource.recordID)??[];
  return relevant.some(interval=>interval.kind==='work'&&interval.starts_at<=start&&interval.ends_at>=end)
   && !relevant.some(interval=>interval.kind!=='work'&&(online||interval.kind!=='online_block')&&overlaps(start,end,interval.starts_at,interval.ends_at))
   && !busy.has(`resource:${resource.recordID}`)
   && !blocked.has(resource.recordID);
 });
 for(const item of pending){
  const resource=free.find(candidate=>item.resourceTypes.includes(candidate.type_id));
  requireThat(resource,'RESOURCE_UNAVAILABLE','Нет свободного подходящего аппарата на выбранное время',409);
  item.resource_id=resource.recordID;
 }
}
