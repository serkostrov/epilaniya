import {requireThat} from '../errors.mjs';
import {requireBranch,requireRecord,readPolicy,filterRecords} from '../access/auth.mjs';
import {decode} from '../store.mjs';
import {buildReadSource,parseReadQuery,readRecord,resolveArchiveClientFilter,nativeVisitIdentitySource,unrepresentedSourcePredicates} from '../read-query.mjs';
import {projectLegacyVisit} from './legacy-correction.mjs';

const ID=/^[1-9][0-9]{0,18}$/;
const baseQuery=()=>({ids:null,filters:[],ranges:[],q:''});
const value=(alias,name)=>`${alias}."values"->'${name}'->>0`;
// JSONB otherwise turns int8 IDs into lossy JavaScript numbers in pg's JSON parser.
const recordJson=alias=>`to_jsonb(${alias})||jsonb_build_object('id',${alias}.id::text,'owned_by',${alias}.owned_by::text)`;
const emptySource='SELECT NULL::bigint AS id,NULL::bigint AS owned_by,NULL::jsonb AS "values" WHERE FALSE';
const canRead=(actor,handle)=>{try{readPolicy(actor,handle);return true;}catch(error){if(error.status===403)return false;throw error;}};
function validDay(day){return /^\d{4}-\d{2}-\d{2}$/.test(day)&&Number(day.slice(0,4))>0&&Number.isFinite(Date.parse(day+'T00:00:00Z'))&&new Date(day+'T00:00:00Z').toISOString().slice(0,10)===day;}
export function parseClientVisitHistoryQuery(params){
 const allowed=new Set(['networkId','branchId','from','to','page','limit','projection']);
 for(const key of params.keys())requireThat(allowed.has(key)&&params.getAll(key).length===1,'INVALID_QUERY','Некорректные параметры истории',422);
 const networkId=params.get('networkId'),branchId=params.get('branchId');
 requireThat(ID.test(networkId??'')&&(!branchId||ID.test(branchId)),'INVALID_ID','Укажите сеть и филиал',422);
 const number=(name,fallback,max)=>{const raw=params.get(name);requireThat(raw===null||/^[1-9][0-9]*$/.test(raw)&&Number.isSafeInteger(Number(raw))&&Number(raw)<=max,'INVALID_PAGINATION','Некорректная страница истории',422);return raw===null?fallback:Number(raw);};
 const from=params.get('from'),to=params.get('to');
 requireThat((from===null||validDay(from))&&(to===null||validDay(to))&&(!from||!to||from<=to),'INVALID_DATE_RANGE','Укажите корректный период',422);
 const projection=params.get('projection');
 requireThat(projection===null||projection==='visit_records','INVALID_PROJECTION','Неизвестный вид истории посещений',422);
 return{networkId,branchId:branchId||null,from,to,page:number('page',1,100000),limit:number('limit',20,100),
  ...(projection&&{projection})};
}

/** One relation is filtered, counted and paginated before any page enrichment. */
export function buildClientVisitHistoryQuery(tx,actor,clientId,query,{nativeQuery,sourceQuery,readBranches=true}={}){
 const args=[],builder={param(v){args.push(v);return'$'+args.length;}};
 const add=source=>{const offset=args.length;args.push(...source.args);return source.sql.replace(/\$(\d+)/g,(_,n)=>'$'+(Number(n)+offset));};
 const native=nativeQuery?add(buildReadSource(tx,actor,'visits',nativeQuery)):emptySource;
 const source=sourceQuery?add(buildReadSource(tx,actor,'legacy_visits',sourceQuery,{includeRepresentedSources:true})):emptySource;
 const branches=readBranches?add(buildReadSource(tx,actor,'branches',baseQuery())):emptySource;
 const links=nativeVisitIdentitySource(tx,actor,builder);
 const start=value('v','starts_at'),correction=`CASE WHEN jsonb_typeof(a."values"->'operator_correction_json'->0)='string' THEN CASE WHEN pg_input_is_valid(a."values"->'operator_correction_json'->>0,'jsonb') THEN (a."values"->'operator_correction_json'->>0)::jsonb END ELSE a."values"->'operator_correction_json'->0 END`;
 const local=`COALESCE((${correction})->>'startsAtLocal',${value('a','starts_at_local')})`;
 const day=`COALESCE(left(${local},10),${value('a','visit_date_local')})`;
 const localValid=`${local} ~ '^\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}:\\d{2}$' AND pg_input_is_valid(${local},'timestamp')`;
 const nativeLocal=`CASE WHEN pg_input_is_valid(${start},'timestamp with time zone') AND z.name IS NOT NULL THEN to_char((${start})::timestamptz AT TIME ZONE z.name,'YYYY-MM-DD"T"HH24:MI:SS') END`;
 const filters=[];if(query.from)filters.push(`date_local>=${builder.param(query.from)}`);if(query.to)filters.push(`date_local<=${builder.param(query.to)}`);
 const limit=builder.param(query.limit),offset=builder.param((query.page-1)*query.limit);
 const order='date_local DESC NULLS LAST, starts_local DESC NULLS LAST, kind ASC, record_id DESC';
 const sql=`WITH history_native_links AS MATERIALIZED (${links}), history_branches AS MATERIALIZED (${branches}),
 history_native AS (
  SELECT 'visit'::text AS kind,v.id AS record_id,${recordJson('v')} AS record,${nativeLocal} AS starts_local,left(${nativeLocal},10) AS date_local
  FROM (${native}) v LEFT JOIN history_branches b ON b.id::text=${value('v','branch_id')}
  LEFT JOIN pg_timezone_names z ON z.name=${value('b','timezone')}
 ), history_source AS (
  SELECT 'source'::text AS kind,a.id AS record_id,${recordJson('a')} AS record,
   CASE WHEN ${localValid} THEN replace(${local},' ','T') END AS starts_local,
   CASE WHEN ${day} ~ '^\\d{4}-\\d{2}-\\d{2}$' AND pg_input_is_valid(${day},'date') THEN ${day} END AS date_local
  FROM (${source}) a WHERE ${unrepresentedSourcePredicates('a').join(' AND ')}
 ), history AS (SELECT * FROM history_native UNION ALL SELECT * FROM history_source),
 filtered AS MATERIALIZED (SELECT * FROM history ${filters.length?'WHERE '+filters.join(' AND '):''})
 SELECT counts.total,page.* FROM (SELECT count(*)::text AS total FROM filtered) counts
 LEFT JOIN LATERAL (SELECT * FROM filtered ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}) page ON TRUE
 ORDER BY ${order.replaceAll(/\b(date_local|starts_local|kind|record_id)\b/g,'page.$1')}`;
 return{sql,args};
}

const text=value=>typeof value==='string'&&value.trim()?value.trim():null;
const instant=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
export function clientVisitHistoryRow(entry,{branches=new Map(),employees=new Map(),states=new Map(),serviceNames=new Map()}={}){
 const row=entry.record,source=entry.kind==='source',branch=branches.get(row.branch_id);
 const effective=source?projectLegacyVisit(row):null,state=states.get(row.state_id);
 const status=source?text(effective.effective_status):text(state?.name??state?.code);
 const normalized=source?status?.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё','е'):null;
 const attendance=source?(normalized==='клиент пришел'?true:normalized==='клиент не пришел'?false:null):state?.counts_as_attended===true?true:state?.code==='no_show'?false:null;
 return{recordID:`${entry.kind}:${row.recordID}`,revision:row.revision,kind:entry.kind,reference:{module:source?'legacy_visits':'visits',recordID:row.recordID},
  dateLocal:entry.date_local??null,startsAt:source?null:instant(row.starts_at),startsAtLocal:entry.starts_local??null,endsAt:source?null:instant(row.ends_at),
  branchId:row.branch_id??null,branchName:text(branch?.name),employeeName:source?text(effective.effective_employee_name):row.employee_id?text(employees.get(row.employee_id)?.full_name):text(row.employee_name_snapshot),
  serviceNames:source?(effective.effective_service_names??[]).filter(name=>typeof name==='string'&&name.trim()).map(name=>name.trim()):serviceNames.get(row.recordID)??[],
  statusLabel:status,attendance,paymentState:source?null:text(row.payment_state)};
}

export async function readClientVisitHistory(tx,actor,clientId,query,{readClient=readRecord}={}){
 requireThat(ID.test(clientId)&&query.networkId===actor.networkId,'INVALID_ID','Укажите клиента текущей сети',422);
 const client=await readClient(tx,actor,'clients',clientId);requireRecord(actor,client);
 requireThat(client.recordID===clientId&&filterRecords(actor,'clients',[client]).length===1,'NOT_FOUND','Клиент не найден',404);
 if(query.branchId)requireBranch(actor,query.branchId);
 const nativeAllowed=canRead(actor,'visits'),sourceAllowed=query.projection!=='visit_records'&&canRead(actor,'legacy_visits');
 requireThat(nativeAllowed||sourceAllowed,'ROLE_FORBIDDEN','Нет доступа к истории посещений',403);
 const nativeQuery=nativeAllowed?{...baseQuery(),filters:[{field:'client_id',value:clientId},...(query.branchId?[{field:'branch_id',value:query.branchId}]:[])]}:null;
 const sourceQuery=sourceAllowed?await resolveArchiveClientFilter(tx,actor,'legacy_visits',parseReadQuery('legacy_visits',new URLSearchParams({'filter.client_candidate_id':clientId,...(query.branchId?{'filter.branch_id':query.branchId}:{})}))):null;
 const built=buildClientVisitHistoryQuery(tx,actor,clientId,query,{nativeQuery,sourceQuery,readBranches:canRead(actor,'branches')});
 const result=await tx.query(built.sql,built.args),total=Number(result.rows[0]?.total??0);
 requireThat(Number.isSafeInteger(total),'RESULT_TOO_LARGE','Уточните период истории',422);
 const entries=result.rows.filter(row=>row.record_id!==null&&row.record_id!==undefined).map(row=>({kind:row.kind,date_local:row.date_local,starts_local:row.starts_local,record:decode(row.kind==='visit'?'visits':'legacy_visits',row.record)}));
 for(const entry of entries){const handle=entry.kind==='visit'?'visits':'legacy_visits';requireThat(filterRecords(actor,handle,[entry.record]).length===1,'READ_SCOPE_MISMATCH','Не удалось подтвердить доступ к истории',500);}
 const lookup=async(handle,ids)=>{
  if(!canRead(actor,handle)||!ids.length)return new Map();const records=[];
  for(let i=0;i<ids.length;i+=100){const scoped=buildReadSource(tx,actor,handle,{...baseQuery(),ids:ids.slice(i,i+100)});records.push(...filterRecords(actor,handle,(await tx.query(scoped.sql,scoped.args)).rows.map(row=>decode(handle,row))));}
  return new Map(records.map(row=>[row.recordID,row]));
 };
 const distinct=field=>[...new Set(entries.map(entry=>entry.record[field]).filter(Boolean))];
 const branches=await lookup('branches',distinct('branch_id')),employees=await lookup('employees',distinct('employee_id')),states=await lookup('lifecycle_states',distinct('state_id'));
 const nativeIds=entries.filter(entry=>entry.kind==='visit').map(entry=>entry.record.recordID),names=new Map(nativeIds.map(id=>[id,[]]));
 if(nativeIds.length&&canRead(actor,'visit_items')){
  const source=buildReadSource(tx,actor,'visit_items',baseQuery()),args=[...source.args,nativeIds];
  const result=await tx.query(`WITH visible AS (${source.sql}) SELECT r.* FROM visible r WHERE ${value('r','visit_id')}=ANY($${args.length}::text[]) ORDER BY r.id LIMIT 10001`,args);
  requireThat(result.rows.length<=10000,'HISTORY_SERVICE_LIMIT','Уточните страницу истории: слишком много услуг',422);
  const items=filterRecords(actor,'visit_items',result.rows.map(row=>decode('visit_items',row))),services=await lookup('services',[...new Set(items.map(item=>item.service_id).filter(Boolean))]);
  for(const item of items){const name=text(item.name_snapshot??services.get(item.service_id)?.name);if(name&&names.has(item.visit_id)&&!names.get(item.visit_id).includes(name))names.get(item.visit_id).push(name);}
 }
 return{clientId,networkId:actor.networkId,branchId:query.branchId,page:query.page,limit:query.limit,total,records:entries.map(entry=>clientVisitHistoryRow(entry,{branches,employees,states,serviceNames:names}))};
}
