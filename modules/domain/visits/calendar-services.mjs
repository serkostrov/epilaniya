import {buildReadSource} from '../read-query.mjs';
import {decode} from '../store.mjs';
import {filterRecords,readPolicy} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';

// The caller's visits have already passed the canonical read policy. The item
// source applies its own parent/branch policy before joining this bounded page.
export async function withCalendarServices(tx,actor,visits){
 readPolicy(actor,'visit_items');readPolicy(actor,'services');
 if(!visits.length)return visits;
 const query={ids:null,filters:[],ranges:[],q:''};
 const items=buildReadSource(tx,actor,'visit_items',query);
 const args=[...items.args,visits.map(visit=>visit.recordID)];
 const result=await tx.query(`WITH visible AS NOT MATERIALIZED (${items.sql}) SELECT r.* FROM visible r WHERE r."values"->'visit_id'->>0=ANY($${args.length}::text[]) ORDER BY r."values"->'visit_id'->>0, CASE WHEN r."values"->'line_number'->>0 ~ '^\\d+$' THEN (r."values"->'line_number'->>0)::numeric END, r.id LIMIT 10001`,args);
 requireThat(result.rows.length<=10000,'CALENDAR_SERVICE_LIMIT','Уточните период журнала: слишком много строк услуг',422);
 const lines=filterRecords(actor,'visit_items',result.rows.map(row=>decode('visit_items',row)))
  .filter(line=>line.service_id||(!line.retail_item_id&&line.name_snapshot));
 const ids=[...new Set(lines.map(line=>line.service_id).filter(Boolean))],names=new Map();
 // At most one query per 100 distinct services; no per-visit or per-item reads.
 for(let offset=0;offset<ids.length;offset+=100){
  const source=buildReadSource(tx,actor,'services',{...query,ids:ids.slice(offset,offset+100)});
  for(const service of filterRecords(actor,'services',(await tx.query(source.sql,source.args)).rows.map(row=>decode('services',row))))names.set(service.recordID,service.name);
 }
 const summaries=new Map(visits.map(visit=>[visit.recordID,[]]));
 for(const line of lines){
  const list=summaries.get(line.visit_id);
  // A snapshot is the historical service name actually booked. Missing catalog
  // rows do not turn a known snapshot into a guessed service or employee label.
  const name=String(line.name_snapshot??names.get(line.service_id)??'').trim();
  if(list&&name&&!list.includes(name))list.push(name);
 }
 return visits.map(visit=>({...visit,service_names:summaries.get(visit.recordID)}));
}
