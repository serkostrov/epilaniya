import {requireBranch,requireRecord,filterRecords,readPolicy} from '../access/auth.mjs';
import {DomainError,requireThat} from '../errors.mjs';
import {readRecord} from '../read-query.mjs';
import {digest,identifier} from '../store.mjs';
import {parseVisitHistoryQuery} from './visit-history.mjs';

const ID=/^[1-9]\d{0,18}$/;
const labels={startsAtLocal:'Начало',clientName:'Клиент',employeeName:'Сотрудник',status:'Статус',serviceNames:'Услуги',note:'Комментарий'};
const object=value=>value&&typeof value==='object'&&!Array.isArray(value)?value:null;
const same=(a,b)=>JSON.stringify(a??null)===JSON.stringify(b??null);
const scope=(tx,actor,record,limit)=>digest({v:1,namespace:tx.registry.namespaceID,actor:actor.id,network:actor.networkId,visit:record.recordID,revision:record.revision,limit,employee:actor.employeeId,branches:[...actor.branches].sort(),roles:[...(actor.roleIds??[])].sort(),superuser:actor.superuser,access:actor.access,scopeDate:actor.scopeDate});
function cursorValue(raw,expected){
 if(raw===null)return null;
 requireThat(raw.length>0&&raw.length<=4096&&/^[A-Za-z0-9_-]+$/.test(raw),'INVALID_CURSOR','Обновите историю записи',422);
 let c;try{c=JSON.parse(Buffer.from(raw,'base64url').toString());}catch{requireThat(false,'INVALID_CURSOR','Обновите историю записи',422);}
 requireThat(c&&c.version===1&&c.scope===expected&&typeof c.at==='string'&&Number.isFinite(Date.parse(c.at))&&new Date(c.at).toISOString()===c.at&&ID.test(c.id??''),'INVALID_CURSOR','История или область доступа изменились',422);
 return c;
}
function scalar(payload,key){return Array.isArray(payload?.[key])?payload[key][0]??null:null;}
function json(payload,key){const value=scalar(payload,key);try{return typeof value==='string'?JSON.parse(value):value;}catch{return null;}}
function display(field,value){
 if(value===undefined||value===null)return 'По данным записи';
 if(field==='serviceNames')return Array.isArray(value)&&value.length<=50&&value.every(v=>typeof v==='string'&&v.length<=240)?value.join(', '):null;
 return typeof value==='string'&&value.length<=(field==='note'?4000:240)?value:null;
}
/** The audit belongs to a visible source row; raw snapshots and client IDs never leave this projection. */
export async function readLegacyVisitHistory(tx,actor,legacyVisitId,params,{read=readRecord}={}){
 requireThat(ID.test(legacyVisitId??''),'INVALID_ID','Укажите запись',422);
 const {limit,rawCursor}=parseVisitHistoryQuery(params);
 readPolicy(actor,'legacy_visits');
 const visit=await read(tx,actor,'legacy_visits',legacyVisitId);
 requireThat(visit?.module==='legacy_visits'&&visit.recordID===legacyVisitId&&visit.network_id===actor.networkId&&ID.test(visit.branch_id??''),'NOT_FOUND','Запись недоступна',404);
 requireRecord(actor,visit);requireBranch(actor,visit.branch_id);
 requireThat(filterRecords(actor,'legacy_visits',[visit]).length===1,'NOT_FOUND','Запись недоступна',404);
 requireThat(!visit.visit_id,'VISIT_CARD_CHANGED','Откройте актуальную карточку записи в журнале',409);
 const context=scope(tx,actor,visit,limit),cursor=cursorValue(rawCursor,context),m=tx.module('audit_events');
 const args=[String(m.moduleID),String(tx.registry.namespaceID),actor.networkId,legacyVisitId];
 const at=`date_trunc('milliseconds',COALESCE((r."values"->'occurred_at'->>0)::timestamptz,r.created_at))`;
 let condition='';if(cursor){args.push(cursor.at,cursor.id);condition=`AND (${at},r.id)<($5::timestamptz,$6::numeric)`;}
 args.push(limit+1);
 const result=await tx.query(`SELECT r.id::text AS audit_id,${at} AS event_time,r."values" AS payload FROM ${identifier(m.table)} r WHERE r.rel_module=$1 AND r.rel_namespace=$2 AND r.deleted_at IS NULL AND r."values"->'network_id'->>0=$3 AND r."values"->'entity_kind'->>0='legacy_visits' AND r."values"->'record_id'->>0=$4 AND r."values"->'action_code'->>0='operator_correct' ${condition} ORDER BY event_time DESC,r.id DESC LIMIT $${args.length}`,args);
 const page=result.rows.slice(0,limit),events=[],clientVisible=new Map();
 let canReadReason=false;try{readPolicy(actor,'audit_events');canReadReason=true;}catch(error){if(!(error instanceof DomainError&&[403,404].includes(error.status)))throw error;}
 async function visibleClient(id){
  if(!ID.test(id??''))return false;
  if(clientVisible.has(id))return clientVisible.get(id);
  try{readPolicy(actor,'clients');const client=await read(tx,actor,'clients',id);requireRecord(actor,client);const visible=filterRecords(actor,'clients',[client]).length===1;clientVisible.set(id,visible);return visible;}
  catch(error){if(error instanceof DomainError&&[403,404].includes(error.status)){clientVisible.set(id,false);return false;}throw error;}
 }
 for(const row of page){
  if(!ID.test(row.audit_id??'')||!Number.isFinite(new Date(row.event_time).getTime()))continue;
  const before=object(json(row.payload,'before_json')),after=object(json(row.payload,'after_json'));
  const old=object(before?.operator_correction_json),next=object(after?.operator_correction_json);
  const references=[...new Set([old?.clientId,next?.clientId].filter(Boolean))];
  let visible=Boolean(old&&next);for(const id of references)if(!await visibleClient(id))visible=false;
  const changes=[];
  if(visible)for(const [field,label] of Object.entries(labels)){
   if(!canReadReason&&!['startsAtLocal','status'].includes(field))continue;
   if(same(old[field],next[field]))continue;
   const was=display(field,old[field]),now=display(field,next[field]);
   if(was!==null&&now!==null)changes.push({field,label,before:was,after:now});
  }
  if(visible&&!same(old.clientId,next.clientId))changes.push({field:'clientId',label:'Карточка клиента',before:old.clientId?'Связана':'По данным записи',after:next.clientId?'Изменена':'По данным записи'});
  const reason=visible&&canReadReason?scalar(row.payload,'reason'):null;
  events.push({id:`audit:${row.audit_id}`,occurredAt:new Date(row.event_time).toISOString(),author:{name:'Сотрудник'},action:'operator_correct',label:'Данные записи изменены',changes,...(typeof reason==='string'&&reason.trim()?{reason:reason.slice(0,1000)}:{})});
 }
 const last=page.at(-1);
 return{visitId:visit.recordID,networkId:actor.networkId,revision:visit.revision,events,nextCursor:result.rows.length>limit&&last?Buffer.from(JSON.stringify({version:1,scope:context,at:new Date(last.event_time).toISOString(),id:last.audit_id})).toString('base64url'):null};
}
