import {leadAuditScope,leadNoteEvent,leadNoteProjection,leadNoteTime,readLeadNotePins} from './lead-note-pins.mjs';
import {applyLeadNoteEdits} from './lead-note-edits.mjs';
import {buildReadSource,parseReadQuery,readRecord} from '../read-query.mjs';
import {readPolicy,filterRecords} from '../access/auth.mjs';
import {decode,identifier} from '../store.mjs';
import {requireThat} from '../errors.mjs';

export function parseTimelineQuery(params){
 const seen=new Set();for(const key of params.keys()){requireThat(!seen.has(key)&&['networkId','cursor','limit'].includes(key),'INVALID_TIMELINE_QUERY','Неизвестный или повторный параметр');seen.add(key);}
 const raw=params.get('limit')??'50';requireThat(/^\d+$/.test(raw)&&Number(raw)>=1&&Number(raw)<=100,'INVALID_PAGINATION','Размер страницы: 1–100');
 let cursor=null;
 if(params.has('cursor')){
  const encoded=params.get('cursor');requireThat(encoded.length<=512&&/^[A-Za-z0-9_-]+$/.test(encoded),'INVALID_CURSOR','Некорректная страница истории');
  try{cursor=JSON.parse(Buffer.from(encoded,'base64url').toString('utf8'));}catch{requireThat(false,'INVALID_CURSOR','Некорректная страница истории');}
  requireThat(cursor&&typeof cursor.at==='string'&&Number.isFinite(Date.parse(cursor.at))&&new Date(cursor.at).toISOString()===cursor.at&&typeof cursor.id==='string'&&/^[a-z_]+:\d+$/.test(cursor.id),'INVALID_CURSOR','Некорректная страница истории');
 }
 return{limit:Number(raw),cursor};
}
const canRead=(actor,handle)=>{try{readPolicy(actor,handle);return true;}catch(error){if(error.status===403)return false;throw error;}};
const pick=(row,keys)=>Object.fromEntries(keys.filter(key=>row[key]!==undefined).map(key=>[key,row[key]]));
const fields={
 messages:['recordID','direction','text','external_attachments_json','occurred_at','state','failure_code','thread_id'],
 calls:['recordID','branch_id','direction','started_at','duration_seconds','business_result','provider_result'],
 visits:['recordID','starts_at','ends_at','employee_id','state_id'],
 sales:['recordID','number','sold_at','total_minor','state'],
 sales_tasks:['recordID','revision','title','due_at','done_at','assigned_to','lead_id','client_id','branch_id'],
};

/** A cursor over a single SQL snapshot; no per-source history truncation. */
export async function readLeadTimeline(tx,actor,leadId,params){
 const {limit,cursor}=parseTimelineQuery(params),lead=await readRecord(tx,actor,'leads',leadId);
 const args=[],unions=[];
 const param=value=>{args.push(value);return'$'+args.length;};
 const add=(handle,query,time,extra,payload='to_jsonb(r)')=>{
  if(!canRead(actor,handle))return;
  const source=buildReadSource(tx,actor,handle,parseReadQuery(handle,new URLSearchParams(query)));
  const offset=args.length;args.push(...source.args);const sql=source.sql.replace(/\$(\d+)/g,(_,n)=>'$'+(Number(n)+offset));
  unions.push(`SELECT '${handle}'::text AS kind,'${handle}:'||r.id::text AS event_id,${time} AS event_time,${payload} AS payload FROM (${sql}) r ${extra?.()??''}`);
 };
 const linked=Array.isArray(lead.communication_thread_ids)?lead.communication_thread_ids.filter(id=>/^\d+$/.test(String(id))).map(String):[];
 if(linked.length&&canRead(actor,'communication_threads')){
  // Thread visibility is checked independently; a forged/corrupt lead link must
  // not expose another client's conversation even within the same network.
  const source=buildReadSource(tx,actor,'communication_threads',{...parseReadQuery('communication_threads'),ids:[...new Set(linked)]});
  const visible=(await tx.query(source.sql,source.args)).rows.map(row=>decode('communication_threads',row)).filter(row=>row.client_id===lead.client_id).map(row=>row.recordID);
  if(visible.length)add('messages',{'filter.client_id':lead.client_id},`COALESCE((r."values"->'occurred_at'->>0)::timestamptz,r.created_at)`,()=>{
   const integration=tx.module('integration_events');
   // Only the routing metadata is inspected inside SQL; event payload is never returned.
   // Older and outgoing messages keep their original thread-based history.
   const eventId=`(r."values"->'integration_event_id'->>0)`;
   const result=`(ie."values"->'result_json'->>0)::jsonb->'business_result'`;
   return `LEFT JOIN ${identifier(integration.table)} ie ON ie.id=CASE WHEN ${eventId} ~ '^[0-9]{1,19}$' THEN CASE WHEN ${eventId}::numeric<=9223372036854775807 THEN ${eventId}::bigint END END AND ie.rel_module=${param(integration.moduleID)} AND ie.rel_namespace=${param(tx.registry.namespaceID)} AND ie.deleted_at IS NULL AND ie."values"->'network_id'->>0=${param(actor.networkId)} WHERE r."values"->'thread_id'->>0=ANY(${param(visible)}::text[]) AND (r."values"->'direction'->>0 IS DISTINCT FROM 'in' OR ${result}->>'routingVersion' IS DISTINCT FROM '1' OR (${result}->>'leadId'=${param(leadId)} AND ${result}->'message'->>'recordID'=r.id::text AND ${result}->'message'->>'thread_id'=r."values"->'thread_id'->>0 AND ${result}->'message'->>'client_id'=r."values"->'client_id'->>0))`;
  });
 }
 add('calls',{'filter.lead_id':leadId},`COALESCE((r."values"->'started_at'->>0)::timestamptz,r.created_at)`,
  ()=>`LEFT JOIN public.epilaniya_call_recordings rec ON rec.call_id=r.id AND rec.network_id=${param(actor.networkId)}
   AND rec.lead_id=${param(leadId)} AND (rec.branch_id IS NULL OR rec.branch_id=COALESCE(${param(lead.branch_id??null)}::bigint,rec.branch_id))
   AND r."values"->'branch_id'->>0 IS NOT DISTINCT FROM rec.branch_id::text AND r."values"->'client_id'->>0=${param(lead.client_id??null)}`,
  `to_jsonb(r) || jsonb_build_object('id', r.id::text, 'has_recording', rec.call_id IS NOT NULL)`);
 add('visits',{'filter.lead_id':leadId},'r.created_at');
 add('sales',{'filter.lead_id':leadId},`COALESCE((r."values"->'sold_at'->>0)::timestamptz,r.created_at)`);
 // Only stage IDs are projected from this lead's audit. Raw before/after data
 // and general audit access never cross the timeline API boundary.
 add('sales_tasks',{'filter.lead_id':leadId},`(r."values"->'done_at'->>0)::timestamptz`,()=>`WHERE NULLIF(r."values"->'done_at'->>0,'') IS NOT NULL`);
 const audit=leadAuditScope(tx,actor.networkId,leadId);
 const auditWhere=audit.where('r',audit.args.map(param));
 const {revisions,pinnedNotes}=await readLeadNotePins(tx,actor,audit,!cursor);
 unions.push(`SELECT 'lead_note'::text,'lead_note:'||r.id::text,${leadNoteTime('r')},${leadNoteProjection('r')} FROM ${audit.table} r WHERE ${auditWhere} AND r."values"->'action_code'->>0='add_note'`);
 unions.push(`SELECT 'stage_changed'::text,'stage_changed:'||r.id::text,${leadNoteTime('r')},jsonb_build_object('before',r."values"->'before_json'->>0,'after',r."values"->'after_json'->>0) FROM ${audit.table} r WHERE ${auditWhere} AND (r."values"->'before_json'->>0)::jsonb->>'stage_id' IS DISTINCT FROM (r."values"->'after_json'->>0)::jsonb->>'stage_id' AND (r."values"->'before_json'->>0)::jsonb->>'stage_id' IS NOT NULL`);
 unions.push(`SELECT 'lead_created'::text,${param('lead_created:'+leadId)}::text,${param(lead.createdAt)}::timestamptz,'{}'::jsonb`);
 const condition=cursor?`WHERE event_time<${param(cursor.at)}::timestamptz OR (event_time=${param(cursor.at)}::timestamptz AND event_id<${param(cursor.id)})`:'';
 const rows=(await tx.query(`WITH events(kind,event_id,event_time,payload) AS (${unions.join(' UNION ALL ')}) SELECT * FROM events ${condition} ORDER BY event_time DESC,event_id DESC LIMIT ${param(limit+1)}`,args)).rows;
 const stageIds=[...new Set(rows.slice(0,limit).filter(row=>row.kind==='stage_changed').flatMap(row=>[JSON.parse(row.payload.before)?.stage_id,JSON.parse(row.payload.after)?.stage_id]).filter(Boolean).map(String))];
 const stageNames=new Map();
 if(stageIds.length&&canRead(actor,'lifecycle_states')){
  const source=buildReadSource(tx,actor,'lifecycle_states',{...parseReadQuery('lifecycle_states'),ids:stageIds});
  for(const raw of (await tx.query(source.sql,source.args)).rows){const stage=decode('lifecycle_states',raw);stageNames.set(stage.recordID,String(stage.name??'Этап'));}
 }
 const events=[], callEmployees=[];
 for(const raw of rows.slice(0,limit)){
  let data={};
  if(fields[raw.kind]){
   const row=decode(raw.kind,raw.payload);
   requireThat(filterRecords(actor,raw.kind,[row]).length===1,'READ_SCOPE_MISMATCH','Не удалось проверить область истории',500);
   data=pick(row,fields[raw.kind]);
   if(raw.kind==='calls'&&row.employee_id)callEmployees.push({data,employeeId:row.employee_id});
  }
  if(raw.kind==='calls'&&raw.payload.has_recording===true)data.has_recording=true;
  if(raw.kind==='stage_changed'){
   const before=JSON.parse(raw.payload.before),after=JSON.parse(raw.payload.after);
   data={from:stageNames.get(String(before.stage_id))??'Этап',to:stageNames.get(String(after.stage_id))??'Этап'};
  }
  if(raw.kind==='lead_note'){events.push(leadNoteEvent(raw,actor,revisions.get(raw.payload.recordID)??null));continue;}
  events.push({id:raw.event_id,kind:raw.kind,occurredAt:new Date(raw.event_time).toISOString(),data});
 }
 await applyLeadNoteEdits(tx,actor,audit,[...events.filter(event=>event.kind==='lead_note'),...pinnedNotes]);
 if(callEmployees.length&&canRead(actor,'employees')){
  const ids=[...new Set(callEmployees.map(call=>call.employeeId))];
  const source=buildReadSource(tx,actor,'employees',{...parseReadQuery('employees'),ids});
  const rows=(await tx.query(source.sql,source.args)).rows.map(row=>decode('employees',row));
  const names=new Map(filterRecords(actor,'employees',rows).map(row=>[row.recordID,row.full_name]));
  for(const {data,employeeId} of callEmployees){
   const name=names.get(employeeId);
   if(name)data.employee_name=name;
  }
 }
 const openTasks=[];
 if(canRead(actor,'sales_tasks')){
  const source=buildReadSource(tx,actor,'sales_tasks',parseReadQuery('sales_tasks',new URLSearchParams({'filter.lead_id':leadId})));
  const result=await tx.query(`SELECT r.* FROM (${source.sql}) r WHERE NULLIF(r."values"->'done_at'->>0,'') IS NULL ORDER BY (r."values"->'due_at'->>0)::timestamptz NULLS LAST,r.id`,source.args);
  for(const row of filterRecords(actor,'sales_tasks',result.rows.map(raw=>decode('sales_tasks',raw))))openTasks.push(pick(row,fields.sales_tasks));
 }
 const last=events.at(-1);return{events,openTasks,...(!cursor&&{pinnedNotes}),nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify({at:last.occurredAt,id:last.id})).toString('base64url'):null};
}
