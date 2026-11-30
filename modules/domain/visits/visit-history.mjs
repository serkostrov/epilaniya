import {definitions} from '../config.mjs';
import {buildReadSource,readRecord} from '../read-query.mjs';
import {fieldsFor,filterRecords,readPolicy} from '../access/auth.mjs';
import {decode,digest,identifier} from '../store.mjs';
import {DomainError,requireThat} from '../errors.mjs';

const visitFields=['client_id','employee_id','branch_id','resource_id','starts_at','ends_at','duration_minutes','state_id','payment_state','note','cancel_reason','category_ids'];
const itemFields=['name_snapshot','service_id','quantity','base_unit_price_minor','discount_bps','final_amount_minor','duration_minutes','resource_id','client_product_unit_id'];
const hasRead=(actor,module)=>{try{readPolicy(actor,module);return true;}catch(e){if(e instanceof DomainError&&e.status===403)return false;throw e;}};
const scope=(tx,actor,visit,limit)=>digest({v:1,namespace:tx.registry.namespaceID,actor:actor.id,network:actor.networkId,visit:visit.recordID,revision:visit.revision,limit,employee:actor.employeeId,branches:[...actor.branches].sort(),roles:[...(actor.roleIds??[])].sort(),superuser:actor.superuser,access:actor.access,scopeDate:actor.scopeDate});
const object=value=>value&&typeof value==='object'&&!Array.isArray(value)?value:null;
const same=(a,b)=>JSON.stringify(a??null)===JSON.stringify(b??null);
const allowedSnapshot=(actor,module,row)=>row&&row.module===module&&filterRecords(actor,module,[row]).length===1;
function authorName(value,identity={}){
 const name=String(value??'').trim(),lower=name.toLowerCase();
 if(!name||/^\d+$/.test(name)||[identity.id,identity.handle,identity.email].some(value=>value!=null&&String(value).trim().toLowerCase()===lower))return null;
 return name;
}
async function visitAuthors(tx,actor,authorIds){
 const authors=new Map(authorIds.map(id=>[id,'Сотрудник']));
 if(!authorIds.length)return authors;
 const users=new Map((await tx.query('SELECT id::text,name,handle,email FROM users WHERE id=ANY($1::bigint[]) AND deleted_at IS NULL',[authorIds])).rows.map(user=>[user.id,user]));
 for(const [id,user]of users)authors.set(id,authorName(user.name,user)??'Сотрудник');
 if(!hasRead(actor,'employees'))return authors;
 const module=tx.module('employees');
 if(!fieldsFor(actor,module.definition).some(field=>field.name==='full_name'))return authors;
 // Count bindings before reader scope: a hidden duplicate is still ambiguous.
 // Each page contains at most 50 authors; each author contributes at most 2 IDs.
 const bindings=(await tx.query(`SELECT author.user_id,employee.id::text AS employee_id FROM unnest($4::text[]) AS author(user_id) CROSS JOIN LATERAL (SELECT r.id FROM ${identifier(module.table)} r WHERE r.rel_module=$1 AND r.rel_namespace=$2 AND r.deleted_at IS NULL AND r."values"->'network_id'->>0=$3 AND r."values"->'user_id'->>0=author.user_id ORDER BY r.id LIMIT 2) employee`,[String(module.moduleID),String(tx.registry.namespaceID),actor.networkId,authorIds])).rows;
 const byUser=new Map();
 for(const binding of bindings){const ids=byUser.get(binding.user_id)??[];ids.push(binding.employee_id);byUser.set(binding.user_id,ids);}
 const candidates=new Map([...byUser].filter(([,ids])=>ids.length===1).map(([id,ids])=>[ids[0],id]));
 if(!candidates.size)return authors;
 // The canonical source includes live branch assignments and own-employee ACL.
 const source=buildReadSource(tx,actor,'employees',{ids:[...candidates.keys()],filters:[],ranges:[],q:''});
 const employees=filterRecords(actor,'employees',(await tx.query(source.sql,source.args)).rows.map(row=>decode('employees',row)));
 for(const employee of employees){
  const id=candidates.get(employee.recordID);
  if(id!==employee.user_id)continue;
  const name=authorName(employee.full_name,users.get(id)??{id});
  if(name)authors.set(id,name);
 }
 return authors;
}
export function parseVisitHistoryQuery(params){
 const seen=new Set();for(const [key]of params){requireThat(['networkId','limit','cursor'].includes(key)&&!seen.has(key),'INVALID_QUERY','Некорректные параметры истории',422);seen.add(key);}
 const raw=params.get('limit');requireThat(raw===null||/^[1-9]\d*$/.test(raw)&&Number(raw)<=50,'INVALID_PAGINATION','История: от 1 до 50 событий',422);
 return{limit:raw===null?25:Number(raw),rawCursor:params.get('cursor')};
}
function cursorValue(raw,expected){
 if(raw===null)return null;
 requireThat(raw.length>0&&raw.length<=4096&&/^[A-Za-z0-9_-]+$/.test(raw),'INVALID_CURSOR','Обновите историю записи',422);
 let c;try{c=JSON.parse(Buffer.from(raw,'base64url').toString());}catch{requireThat(false,'INVALID_CURSOR','Обновите историю записи',422);}
 requireThat(c&&c.version===1&&c.scope===expected&&typeof c.at==='string'&&Number.isFinite(Date.parse(c.at))&&new Date(c.at).toISOString()===c.at&&typeof c.id==='string'&&/^(audit|created):[1-9]\d{0,18}$/.test(c.id),'INVALID_CURSOR','История или область доступа изменились',422);
 return c;
}
export async function projectVisitAudit(tx,actor,visit,raw,{read=readRecord,authors=new Map()}={}){
 const module=raw.entity_kind;
 if(!['visits','visit_items'].includes(module)||!hasRead(actor,module))return null;
 const before=object(raw.before_json),after=object(raw.after_json);
 if(module==='visits'&&raw.record_id!==visit.recordID)return null;
 if(module==='visit_items'&&(![before,after].some(row=>row?.visit_id===visit.recordID)||[before,after].some(row=>row&&row.visit_id!==visit.recordID)))return null;
 // History cannot disclose a formerly different branch/employee's private fields.
 const oldVisible=!before||allowedSnapshot(actor,module,before),newVisible=!after||allowedSnapshot(actor,module,after);
 const fields=fieldsFor(actor,definitions[module]).filter(field=>(module==='visits'?visitFields:itemFields).includes(field.name));
 const changes=[];
 const refCache=new Map();
 async function display(field,value){
  if(value==null||value==='')return null;
  if(field.reference){
   const ids=Array.isArray(value)?value:[value],labels=[];
   for(const id of ids){
    if(!/^[1-9]\d*$/.test(String(id))||!hasRead(actor,field.reference)){labels.push('Недоступно');continue;}
    const key=field.reference+':'+id;
    if(!refCache.has(key)){
     try{const r=await read(tx,actor,field.reference,String(id));refCache.set(key,String(r.full_name??r.name??r.title??r.name_snapshot??r.code??'Запись'));}
     catch(e){if(e instanceof DomainError&&[403,404].includes(e.status))refCache.set(key,'Недоступно');else throw e;}
    }
    labels.push(refCache.get(key));
   }
   return labels.join(', ');
  }
  if(field.options&&Object.hasOwn(field.options,String(value)))return String(field.options[String(value)]);
  return typeof value==='string'||typeof value==='number'||typeof value==='boolean'?String(value):null;
 }
 if(oldVisible&&newVisible)for(const field of fields){
  if(same(before?.[field.name],after?.[field.name]))continue;
  changes.push({field:field.name,label:field.label,type:field.logical_type,before:await display(field,before?.[field.name]),after:await display(field,after?.[field.name])});
 }
 const action=String(raw.action_code??'change');
 const label=module==='visit_items'?'Изменены услуги':action==='create'?'Запись создана':action==='correct'?'Запись исправлена':'Запись изменена';
 const name=authors.get(raw.actor_id)??(raw.actor_id===actor.id?authorName(actor.name,actor):null)??'Сотрудник';
 return{id:'audit:'+raw.record_id_audit,occurredAt:new Date(raw.occurred_at).toISOString(),author:{name},action,label,changes,...(oldVisible&&newVisible&&typeof raw.reason==='string'&&raw.reason.trim()?{reason:raw.reason.slice(0,1000)}:{})};
}
export async function readVisitHistory(tx,actor,visitId,params){
 const {limit,rawCursor}=parseVisitHistoryQuery(params),visit=await readRecord(tx,actor,'visits',visitId);
 const context=scope(tx,actor,visit,limit),cursor=cursorValue(rawCursor,context);
 const m=tx.module('audit_events'),args=[String(m.moduleID),String(tx.registry.namespaceID),actor.networkId,visitId];
 const table=identifier(m.table),item=hasRead(actor,'visit_items');
 const related=item?`OR (r."values"->'entity_kind'->>0='visit_items' AND ((r."values"->'before_json'->>0)::jsonb->>'visit_id'=$4 OR (r."values"->'after_json'->>0)::jsonb->>'visit_id'=$4))`:'';
 const where=`r.rel_module=$1 AND r.rel_namespace=$2 AND r.deleted_at IS NULL AND r."values"->'network_id'->>0=$3 AND ((r."values"->'entity_kind'->>0='visits' AND r."values"->'record_id'->>0=$4) ${related})`;
 args.push(visit.createdAt);args.push(visit.source_legacy_visit_id?'imported':'created');
 let condition='';if(cursor){args.push(cursor.at,cursor.id);condition=`WHERE (event_time,event_id)<($7::timestamptz,$8::text)`;}
 args.push(limit+1);
 const sql=`WITH events AS (SELECT 'audit'::text AS kind,'audit:'||r.id::text AS event_id,date_trunc('milliseconds',COALESCE((r."values"->'occurred_at'->>0)::timestamptz,r.created_at)) AS event_time,r."values" AS payload,r.id::text AS audit_id FROM ${table} r WHERE ${where} UNION ALL SELECT $6::text,'created:'||$4::text,date_trunc('milliseconds',$5::timestamptz),NULL::jsonb,NULL::text WHERE NOT EXISTS(SELECT 1 FROM ${table} r WHERE ${where} AND r."values"->'entity_kind'->>0='visits' AND r."values"->'action_code'->>0='create')) SELECT * FROM events ${condition} ORDER BY event_time DESC,event_id DESC LIMIT $${args.length}`;
 const rows=(await tx.query(sql,args)).rows,page=rows.slice(0,limit);
 const authorIds=[...new Set(page.flatMap(row=>row.payload?.actor_id?.[0]?[String(row.payload.actor_id[0])]:[]))].filter(id=>/^[1-9]\d*$/.test(id));
 const authors=await visitAuthors(tx,actor,authorIds);
 const events=[];
 for(const row of page){
  if(row.kind!=='audit'){events.push({id:row.event_id,occurredAt:new Date(row.event_time).toISOString(),author:{name:'Система'},action:row.kind,label:row.kind==='imported'?'Запись импортирована':'Запись создана',changes:[]});continue;}
  const p=row.payload,scalar=k=>p[k]?.[0]??null,json=k=>{const x=scalar(k);try{return typeof x==='string'?JSON.parse(x):x;}catch{return null;}};
  const event=await projectVisitAudit(tx,actor,visit,{record_id_audit:row.audit_id,entity_kind:scalar('entity_kind'),record_id:scalar('record_id'),actor_id:scalar('actor_id'),action_code:scalar('action_code'),occurred_at:row.event_time,before_json:json('before_json'),after_json:json('after_json'),reason:scalar('reason')},{authors});
  if(event)events.push(event);
 }
 const last=page.at(-1);
 return{visitId:visit.recordID,networkId:actor.networkId,revision:visit.revision,events,nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify({version:1,scope:context,at:new Date(last.event_time).toISOString(),id:last.event_id})).toString('base64url'):null};
}
