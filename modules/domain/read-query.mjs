import {canReadFinanceOverview,cashPrivateFields,requireFinanceOverview,requireFinanceReadScope} from './finance/finance-visibility.mjs';
import {definitions} from './config.mjs';
import {DomainError,requireThat} from './errors.mjs';
import {decode,digest,identifier} from './store.mjs';
import {filterRecords,readPolicy} from './access/auth.mjs';
import {projectLegacyVisit} from './visits/legacy-correction.mjs';
import {projectLegacySource} from './imports/legacy-source-projection.mjs';
import {withCalendarServices} from './visits/calendar-services.mjs';
import {resolveEmployeeIdentity} from './imports/source-employee-identity.mjs';
import {loadSourceEmployeeIdentityContext} from './imports/source-employee-aliases.mjs';

const hiddenFields=new Set(['secret_ref','settings_json']);
const searchableFields=new Set(['name','full_name','first_name','last_name','middle_name','code','title','number','phone','email','address','category','group_name','title_snapshot','name_snapshot','phone_raw','phone_normalized','raw_value','normalized_value','label','slug']);
const systemFields={recordID:{column:'id',type:'N'},createdAt:{column:'created_at',type:'T'},updatedAt:{column:'updated_at',type:'T'}};
const literal=value=>`'${String(value).replaceAll("'","''")}'`;
const scalar=field=>!field.multi&&!['J','FS'].includes(field.logical_type)&&!field.logical_type.startsWith('RS:');

function publicField(handle,name){
 const field=definitions[handle]?.fields.find(field=>field.name===name);
 requireThat(field&&!hiddenFields.has(name)&&scalar(field),'INVALID_QUERY_FIELD','Поле недоступно для поиска или сортировки',422,{field:name});
 return field;
}
function wholeNumber(value,fallback,name,max=Number.MAX_SAFE_INTEGER){
 if(value===null)return fallback;
 requireThat(/^\d+$/.test(value)&&Number.isSafeInteger(Number(value))&&Number(value)<=max&&(name!=='limit'||Number(value)>0),'INVALID_PAGINATION','Неверные параметры страницы',422,{field:name});
 return Number(value);
}
function dateBound(value,type,name){
 const dateOnly=type==='D';
 requireThat(dateOnly?/^\d{4}-\d{2}-\d{2}$/.test(value):/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value),'INVALID_DATE_RANGE','Укажите ISO дату или время с часовым поясом',422,{field:name});
 const parsed=new Date(dateOnly?`${value}T00:00:00Z`:value);
 const day=value.slice(0,10),calendarDay=new Date(`${day}T00:00:00Z`);
 requireThat(Number(value.slice(0,4))>0&&Number.isFinite(parsed.getTime())&&Number.isFinite(calendarDay.getTime())&&calendarDay.toISOString().slice(0,10)===day,'INVALID_DATE_RANGE','Некорректная дата',422,{field:name});
 return dateOnly?value:parsed.toISOString();
}
export function parseReadQuery(handle,params=new URLSearchParams()){
 requireThat(definitions[handle],'UNKNOWN_MODULE','Неизвестная сущность',404);
 const pagination=params.get('pagination');
 requireThat(pagination===null||pagination==='cursor','INVALID_PAGINATION','Неверный режим страницы',422);
 requireThat(pagination==='cursor'||!params.has('cursor'),'INVALID_CURSOR','Укажите режим cursor',422);
 requireThat(pagination!=='cursor'||!params.has('offset'),'INVALID_PAGINATION','Cursor нельзя сочетать со смещением',422);
 const cursor=params.get('cursor');
 if(cursor!==null)requireThat(cursor.length>0&&cursor.length<=4096&&/^[A-Za-z0-9_-]+$/.test(cursor),'INVALID_CURSOR','Некорректная страница списка',422);
 const result={pagination, cursor,offset:wholeNumber(params.get('offset'),0,'offset'),limit:wholeNumber(params.get('limit'),100,'limit',500),q:(params.get('q')??'').trim(),sort:params.get('sort')??'recordID',direction:params.get('direction')??'asc',filters:[],ranges:[],ids:null};
 if(params.has('visitHistory')||params.has('withoutFuture')){
  requireThat(handle==='clients','INVALID_QUERY_FIELD','Фильтр истории доступен только для клиентов',422);
  if(params.has('visitHistory')){
   requireThat(['no_show','booked'].includes(params.get('visitHistory')),'INVALID_FILTER','Выберите вариант истории посещений',422);
   result.visitHistory=params.get('visitHistory');
  }
  if(params.has('withoutFuture')){
   requireThat(['true','false'].includes(params.get('withoutFuture')),'INVALID_FILTER','Неверное значение фильтра будущей записи',422);
   result.withoutFuture=params.get('withoutFuture')==='true';
  }
 }
 if(params.has('projection'))requireThat(
  handle==='visits'&&params.get('projection')==='calendar_services' ||
  handle==='clients'&&params.get('projection')==='visit_records'&&(params.has('visitHistory')||params.has('withoutFuture')),
  'INVALID_PROJECTION','Неизвестный вид списка записей',422);
 result.projection=params.get('projection');
 if(params.has('ids')){
  const raw=params.get('ids');requireThat(raw.length<=2100&&/^\d{1,20}(,\d{1,20})*$/.test(raw),'INVALID_IDS','Передайте до 100 идентификаторов через запятую');
  const ids=[...new Set(raw.split(',').map(id=>BigInt(id).toString()))];requireThat(ids.length<=100&&ids.every(id=>BigInt(id)<=9223372036854775807n),'INVALID_IDS','Передайте до 100 допустимых идентификаторов');result.ids=ids;
 }
 requireThat(result.q.length<=200,'INVALID_SEARCH','Поиск ограничен 200 символами');
 requireThat(['asc','desc'].includes(result.direction),'INVALID_SORT','Неверное направление сортировки');
 if(!Object.hasOwn(systemFields,result.sort))publicField(handle,result.sort);
 const seen=new Set();
 for(const [key,value]of params){
  requireThat(!seen.has(key),'DUPLICATE_QUERY_PARAMETER','Параметр указан повторно',422,{field:key});seen.add(key);
  if(key.startsWith('filter.')){
   const field=key.slice(7);
   if(field==='pipeline_code'&&handle==='leads'){
    requireThat(/^[a-z][a-z0-9_-]{0,63}$/.test(value),'INVALID_FILTER','Некорректный код воронки');
   }else if(field==='client_candidate_id'){
    requireThat(handle==='legacy_visits','INVALID_QUERY_FIELD','Поле недоступно для фильтрации',422,{field});
    requireThat(/^\d{1,20}$/.test(value)&&BigInt(value)<=9223372036854775807n,'INVALID_FILTER','Неверный клиент',422,{field});
   }else if(field==='scope_json.purpose'||field==='scope_json.branchId'){
    requireThat(handle==='calculation_runs','INVALID_QUERY_FIELD','Поле недоступно для фильтрации',422,{field});
    requireThat(field==='scope_json.purpose'?/^[a-z_]{1,64}$/.test(value):/^\d{1,20}$/.test(value)&&BigInt(value)<=9223372036854775807n,'INVALID_FILTER','Неверное значение фильтра',422,{field});
   }else{publicField(handle,field);requireThat(value.length<=1000,'INVALID_FILTER','Слишком длинное значение фильтра');}
   result.filters.push({field,value});
  }
  else if(key.startsWith('search.')){
   const field=key.slice(7);requireThat(['clients','leads'].includes(handle)&&['first_name','last_name','middle_name','full_name','phone'].includes(field),'INVALID_QUERY_FIELD','Поле недоступно для поиска',422,{field});
   requireThat(value.trim().length>0&&value.length<=120,'INVALID_SEARCH','Поиск ограничен 120 символами');
   if(field==='phone')requireThat(/^[+\d\s().-]+$/.test(value)&&value.replace(/\D/g,'').length>=3,'INVALID_SEARCH','Введите минимум три цифры телефона');
   result.filters.push({field:`search.${field}`,value:value.trim()});
  }
  else if(key.startsWith('from.')||key.startsWith('to.')){
   const [bound,...parts]=key.split('.'),field=parts.join('.'),type=handle==='visits'&&field==='calendar_end'&&bound==='from'?'T':Object.hasOwn(systemFields,field)?systemFields[field].type:publicField(handle,field).logical_type;
   requireThat(['D','T'].includes(type),'INVALID_DATE_RANGE','Диапазон разрешён только для даты или времени',422,{field});result.ranges.push({field,bound,value:dateBound(value,type,field),type});
  }else requireThat(['networkId','q','sort','direction','offset','limit','ids','pagination','cursor','projection','visitHistory','withoutFuture'].includes(key),'UNKNOWN_QUERY_PARAMETER','Неизвестный параметр запроса',422,{field:key});
 }
 for(const from of result.ranges.filter(range=>range.bound==='from')){const to=result.ranges.find(range=>range.field===from.field&&range.bound==='to');if(to)requireThat(from.value<to.value,'INVALID_DATE_RANGE','Начало периода должно предшествовать концу',422,{field:from.field});}
 return result;
}

function sqlBuilder(){const args=[];return{args,param(value){args.push(value);return`$${args.length}`;}};}
const valueAt=(alias,field)=>`${alias}."values"->${literal(field)}->>0`;
function jsonAt(alias,field){
 const raw=`${alias}."values"->${literal(field)}->0`,text=valueAt(alias,field);
 // Corteza stores JSON fields as JSON strings in the values array. Native rows
 // can also contain a decoded JSON value; malformed JSON must fail closed.
 return`NULLIF(CASE WHEN jsonb_typeof(${raw})='string' THEN CASE WHEN pg_input_is_valid(${text},'jsonb') THEN (${text})::jsonb END ELSE ${raw} END,'null'::jsonb)`;
}
const archiveCorrection=alias=>jsonAt(alias,'operator_correction_json');
const archiveStart=alias=>`COALESCE(${archiveCorrection(alias)}->>'startsAtLocal',${valueAt(alias,'starts_at_local')})`;
const archiveDate=alias=>`COALESCE(left(${archiveCorrection(alias)}->>'startsAtLocal',10),${valueAt(alias,'visit_date_local')})`;
const archiveStatus=alias=>`COALESCE(${archiveCorrection(alias)}->>'status',${valueAt(alias,'status')})`;
const archiveClient=alias=>`${archiveCorrection(alias)}->>'clientId'`;
function typedValue(handle,alias,field){
 if(Object.hasOwn(systemFields,field))return`${alias}.${identifier(systemFields[field].column)}`;
 if(handle==='visits'&&field==='calendar_end')return`COALESCE(${typedValue(handle,alias,'ends_at')},${typedValue(handle,alias,'starts_at')})`;
 const definition=publicField(handle,field),raw=valueAt(alias,field),type=definition.logical_type;
 if(handle==='legacy_visits'&&field==='starts_at_local')return`(${archiveStart(alias)}) COLLATE "und-x-icu"`;
 if(handle==='legacy_visits'&&field==='visit_date_local')return`CASE WHEN pg_input_is_valid(${archiveDate(alias)},'date') THEN (${archiveDate(alias)})::date END`;
 if(handle==='legacy_visits'&&field==='status')return`(${archiveStatus(alias)}) COLLATE "und-x-icu"`;
 const sqlType=['M','P','N','Q'].includes(type)?'numeric':type==='T'?'timestamp with time zone':type==='D'?'date':null;
 return sqlType?`CASE WHEN pg_input_is_valid(${raw},${literal(sqlType)}) THEN (${raw})::${sqlType} END`:['S','TXT'].includes(type)?`(${raw}) COLLATE "und-x-icu"`:raw;
}
function accessPredicates(tx,actor,handle,alias,builder){
 const module=tx.module(handle),policy=readPolicy(actor,handle),fields=new Set(module.definition.fields.map(field=>field.name));
 const predicates=[`${alias}.rel_module=${builder.param(String(module.moduleID))}`,`${alias}.rel_namespace=${builder.param(String(tx.registry.namespaceID))}`,`${alias}.deleted_at IS NULL`];
 if(handle==='networks'){predicates.push(`${alias}.id::text=${builder.param(actor.networkId)}`);return predicates;}
 predicates.push(`${valueAt(alias,'network_id')}=${builder.param(actor.networkId)}`);
 if(policy.ownEmployeeOnly&&fields.has('employee_id'))predicates.push(handle==='visits'?`${valueAt(alias,'employee_id')}=${builder.param(actor.employeeId??null)}`:`(NULLIF(${valueAt(alias,'employee_id')},'') IS NULL OR ${valueAt(alias,'employee_id')}=${builder.param(actor.employeeId??null)})`);
 if(policy.ownEmployeeOnly&&handle==='employees')predicates.push(`${alias}.id::text=${builder.param(actor.employeeId??null)}`);
 if(handle==='visit_categories')predicates.push(`NULLIF(${valueAt(alias,'branch_id')},'') IS NOT NULL`);
 if(handle==='source_package_snapshots')predicates.push(`${valueAt(alias,'branch_id')} ~ '^[1-9][0-9]*$'`);
 if(handle==='client_products')predicates.push(`(NULLIF(${valueAt(alias,'source_snapshot_id')},'') IS NULL OR (${valueAt(alias,'source_snapshot_id')} ~ '^[1-9][0-9]*$' AND ${valueAt(alias,'branch_id')} ~ '^[1-9][0-9]*$'))`);
 if(policy.unrestrictedBranches)return predicates;
 const branches=builder.param(actor.branches);
 if(handle==='branches')predicates.push(`${alias}.id::text=ANY(${branches}::text[])`);
 if(handle==='employees'&&!policy.ownEmployeeOnly){
  const assignments=tx.module('employee_branches'),today=builder.param(actor.scopeDate??new Date().toISOString().slice(0,10));
  predicates.push(`EXISTS (SELECT 1 FROM ${identifier(assignments.table)} assignment WHERE assignment.rel_module=${builder.param(String(assignments.moduleID))} AND assignment.rel_namespace=${builder.param(String(tx.registry.namespaceID))} AND assignment.deleted_at IS NULL AND ${valueAt('assignment','network_id')}=${builder.param(actor.networkId)} AND ${valueAt('assignment','employee_id')}=${alias}.id::text AND ${valueAt('assignment','branch_id')}=ANY(${branches}::text[]) AND ${valueAt('assignment','active')} IN ('true','1') AND ${valueAt('assignment','valid_from')}<=${today} AND (NULLIF(${valueAt('assignment','valid_to')},'') IS NULL OR ${valueAt('assignment','valid_to')}>=${today}))`);
 }

 for(const field of ['branch_id','origin_branch_id','cash_branch_id'])if(fields.has(field)){
  if(field==='branch_id'&&handle==='source_package_snapshots')continue;
  if(field==='branch_id'&&handle==='client_products'){
   const source=valueAt(alias,'source_snapshot_id'),branch=valueAt(alias,field),allowed=`COALESCE(NULLIF(${alias}."values"->'allowed_branch_ids','null'::jsonb),'[]'::jsonb)`,config=jsonAt(alias,'configuration_snapshot_json');
   // Source references are command-only; strict marker classification is also
   // repeated by filterRecords after decode. Ordinary predicates stay intact.
   predicates.push(`((NULLIF(${source},'') IS NULL AND (NULLIF(${branch},'') IS NULL OR ${branch}=ANY(${branches}::text[]))) OR (${source} ~ '^[1-9][0-9]*$' AND ${branch} ~ '^[1-9][0-9]*$' AND (${config})->>'origin'='yclients_opening_v1' AND jsonb_typeof((${config})->'sourceOpening')='object' AND (${config})->'sourceOpening'->>'financialBasis'='unresolved' AND CASE WHEN jsonb_typeof(${allowed})='array' THEN jsonb_array_length(${allowed})>0 AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${allowed}) allowed_branch(id) WHERE allowed_branch.id IS NULL OR allowed_branch.id !~ '^[1-9][0-9]*$') AND ${allowed} ?| ${branches}::text[] ELSE FALSE END))`);
   continue;
  }
  predicates.push(`(${policy.requiresDirectBranch&&field==='branch_id'?'':`NULLIF(${valueAt(alias,field)},'') IS NULL OR `}${valueAt(alias,field)}=ANY(${branches}::text[]))`);
 }
 if(handle==='retail_items'){
  const branchIds=`COALESCE(NULLIF(${alias}."values"->'branch_ids','null'::jsonb),'[]'::jsonb)`;
  predicates.push(`(CASE WHEN jsonb_typeof(${branchIds})='array' THEN ${branchIds}='[]'::jsonb OR ${branchIds} ?| ${branches}::text[] ELSE FALSE END)`);
 }
 const metadata=`COALESCE(NULLIF(${alias}.meta->'epilaniyaBranchIds','null'::jsonb),'[]'::jsonb)`;
 predicates.push(`(CASE WHEN jsonb_typeof(${metadata})='array' THEN ${policy.requiresParentBranch||handle==='source_package_snapshots'?'':`${metadata}='[]'::jsonb OR `}${metadata} ?| ${branches}::text[] ELSE FALSE END)`);
 if(policy.requiresScope){
  const scope=`COALESCE(${fields.has('scope_json')?jsonAt(alias,'scope_json'):'NULL::jsonb'},${fields.has('policy_versions_json')?`(${jsonAt(alias,'policy_versions_json')})->'scope'`:'NULL::jsonb'})`;
  const ids=`COALESCE(NULLIF((${scope})->'branchIds','null'::jsonb),(${scope})->'branch_ids')`;
  predicates.push(`(CASE WHEN jsonb_typeof(${ids})='array' THEN jsonb_array_length(${ids})>0 AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${ids}) scope_branch(id) WHERE scope_branch.id IS NULL OR NOT(scope_branch.id=ANY(${branches}::text[]))) ELSE FALSE END)`);
 }
 return predicates;
}
const searchPattern=value=>`%${value.toLocaleLowerCase('ru').replaceAll('ё','е').replace(/[\\%_]/g,'\\$&')}%`;
const foldedValue=(alias,field)=>`replace(lower(COALESCE(${valueAt(alias,field)},'') COLLATE "und-x-icu"), 'ё', 'е')`;
function nameSearch(alias,q,builder,field='full_name'){
 const names=['last_name','first_name','middle_name','full_name'];
 const terms=q.trim().split(/\s+/).filter(Boolean);
 const expression=field==='full_name'?`concat_ws(' ',${names.map(name=>foldedValue(alias,name)).join(',')})`:`CASE WHEN COALESCE(${valueAt(alias,'name_parse_status')},'') IN ('','unparsed') THEN COALESCE(NULLIF(${foldedValue(alias,field)},''),${foldedValue(alias,'full_name')}) ELSE ${foldedValue(alias,field)} END`;
 return `(${terms.map(term=>`${expression} COLLATE "und-x-icu" LIKE ${builder.param(searchPattern(term))}`).join(' AND ')})`;
}
function phoneSearch(tx,actor,clientAlias,q,builder){
 let digits=q.replace(/\D/g,'');if(digits.length===11&&digits[0]==='8')digits='7'+digits.slice(1);
 if(!/^[+\d\s().-]+$/.test(q)||digits.length<3)return 'FALSE';
 const contacts=tx.module('client_contacts'),access=accessPredicates(tx,actor,'client_contacts','contact',builder);
 access.push(`${valueAt('contact','client_id')}=${clientAlias}.id::text`,`${valueAt('contact','active')} IN ('true','1')`,`${valueAt('contact','kind')}='phone'`);
 access.push(`(regexp_replace(${valueAt('contact','normalized_value')},'[^0-9]','','g') LIKE ${builder.param(`%${digits}%`)} OR regexp_replace(${valueAt('contact','raw_value')},'[^0-9]','','g') LIKE ${builder.param(`%${digits}%`)})`);
 return `EXISTS (SELECT 1 FROM ${identifier(contacts.table)} contact WHERE ${access.join(' AND ')})`;
}
function personSearch(tx,actor,handle,q,builder,field){
 const matcher=alias=>field==='phone'?phoneSearch(tx,actor,alias,q,builder):field?nameSearch(alias,q,builder,field):`(${nameSearch(alias,q,builder)} OR ${phoneSearch(tx,actor,alias,q,builder)})`;
 if(handle==='clients')return matcher('r');
 const clients=tx.module('clients'),access=accessPredicates(tx,actor,'clients','client',builder);
 access.push(`client.id=CASE WHEN ${valueAt('r','client_id')} ~ '^[0-9]+$' THEN (${valueAt('r','client_id')})::numeric END`,matcher('client'));
 return `EXISTS (SELECT 1 FROM ${identifier(clients.table)} client WHERE ${access.join(' AND ')})`;
}
function textSearch(tx,actor,handle,q,builder){
 if(['clients','leads'].includes(handle))return personSearch(tx,actor,handle,q,builder);
 const pattern=builder.param(`%${q.replace(/[\\%_]/g,'\\$&')}%`),matches=[`${/^\d+$/.test(q)?'':'FALSE AND '}r.id::text ILIKE ${pattern}`];
 for(const field of definitions[handle].fields)if(searchableFields.has(field.name)&&scalar(field)&&!hiddenFields.has(field.name))matches.push(`(${valueAt('r',field.name)}) COLLATE "und-x-icu" ILIKE ${pattern}`);
 return`(${matches.join(' OR ')})`;
}
// Identity links are private query inputs, never a grant to read another visit.
// A deleted row, another namespace or another network cannot suppress history.
export function nativeVisitIdentitySource(tx,actor,builder){
 const module=tx.module('visits');
 return `SELECT n.id::text AS visit_id,${valueAt('n','source_legacy_visit_id')} AS archive_id,${valueAt('n','source_key')} AS source_key
 FROM ${identifier(module.table)} n WHERE n.rel_module=${builder.param(String(module.moduleID))} AND n.rel_namespace=${builder.param(String(tx.registry.namespaceID))}
 AND n.deleted_at IS NULL AND ${valueAt('n','network_id')}=${builder.param(actor.networkId)}`;
}
export function unrepresentedSourcePredicates(alias,links='history_native_links'){
 return [`NOT EXISTS (SELECT 1 FROM ${links} n WHERE n.visit_id=NULLIF(${valueAt(alias,'visit_id')},''))`,
  `NOT EXISTS (SELECT 1 FROM ${links} n WHERE n.archive_id=${alias}.id::text)`,
  `NOT EXISTS (SELECT 1 FROM ${links} n WHERE NULLIF(n.source_key,'')=NULLIF(${valueAt(alias,'source_key')},''))`];
}

/** One scoped history relation, aggregated before the client page/count.
 * Archive client keys are evidence only when they map to exactly one CRM client.
 * A native appointment supersedes its source archive, including changed statuses.
 */
function clientHistoryPredicate(tx,actor,query,builder){
 const source=(handle,alias)=>`SELECT ${alias}.* FROM ${identifier(tx.module(handle).table)} ${alias} WHERE ${accessPredicates(tx,actor,handle,alias,builder).join(' AND ')}`;
 const visits=source('visits','v'),states=source('lifecycle_states','s'),branches=source('branches','b');
 const archives=query.projection==='visit_records'
  ? 'SELECT NULL::bigint AS id,NULL::jsonb AS "values" WHERE FALSE'
  : source('legacy_visits','a');
 // These internal identity aliases never cross the API boundary. Reuse exactly
 // the same source systems and entity kinds as the archive client read path.
 const mapped=tx.module('external_ids'),mapScope=[`m.rel_module=${builder.param(String(mapped.moduleID))}`,`m.rel_namespace=${builder.param(String(tx.registry.namespaceID))}`,'m.deleted_at IS NULL',`${valueAt('m','network_id')}=${builder.param(actor.networkId)}`];
 const native=tx.module('visits'),nativeScope=[`n.rel_module=${builder.param(String(native.moduleID))}`,`n.rel_namespace=${builder.param(String(tx.registry.namespaceID))}`,'n.deleted_at IS NULL',`${valueAt('n','network_id')}=${builder.param(actor.networkId)}`];
 const archiveKey=valueAt('a','client_source_key'),mappingKey=valueAt('m','external_id');
 const correction=jsonAt('a','operator_correction_json');
 const local=`COALESCE(NULLIF((${correction})->>'startsAtLocal',''),${valueAt('a','starts_at_local')})`;
 const status=`replace(lower(trim(COALESCE(NULLIF((${correction})->>'status',''),${valueAt('a','status')})) COLLATE "und-x-icu"),'ё','е')`;
 const at=typedValue('visits','v','starts_at');
 const localStart=`CASE WHEN ${local} ~ '^\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}:\\d{2}$' AND pg_input_is_valid(${local},'timestamp') THEN (${local})::timestamp END`;
 const conditions=[];
 if(query.visitHistory)conditions.push('NOT bool_or(attended)',`bool_or(${query.visitHistory==='no_show'?'no_show':'TRUE'} AND starts_at<=CURRENT_TIMESTAMP)`);
 if(query.withoutFuture)conditions.push(`${query.visitHistory?'NOT ':''}bool_or(upcoming AND starts_at>CURRENT_TIMESTAMP)`);
 return `r.id ${query.visitHistory?'IN':'NOT IN'} (
  WITH history_visits AS MATERIALIZED (${visits}), history_states AS MATERIALIZED (${states}),
   history_archives AS MATERIALIZED (${archives}), history_branches AS MATERIALIZED (${branches}),
   history_native_links AS MATERIALIZED (
    SELECT n.id::text AS visit_id,${valueAt('n','source_legacy_visit_id')} AS archive_id,${valueAt('n','source_key')} AS source_key
    FROM ${identifier(native.table)} n WHERE ${nativeScope.join(' AND ')}
   ), history_archive_rows AS MATERIALIZED (
    SELECT a.*,${localStart} AS local_start,z.name AS time_zone,${status} AS source_status
    FROM history_archives a JOIN history_branches b ON b.id::text=${valueAt('a','branch_id')}
    LEFT JOIN pg_timezone_names z ON z.name=${valueAt('b','timezone')}
    WHERE NOT EXISTS (SELECT 1 FROM history_native_links n WHERE n.visit_id=${valueAt('a','visit_id')})
     AND NOT EXISTS (SELECT 1 FROM history_native_links n WHERE n.archive_id=a.id::text)
     AND NOT EXISTS (SELECT 1 FROM history_native_links n WHERE n.source_key=${valueAt('a','source_key')})
   ), history_archive_times AS MATERIALIZED (
    SELECT a.*,(SELECT min(candidate) FROM (
     SELECT DISTINCT (a.local_start-((sample AT TIME ZONE a.time_zone)-(sample AT TIME ZONE 'UTC'))) AT TIME ZONE 'UTC' AS candidate
     FROM generate_series((a.local_start AT TIME ZONE 'UTC')-interval '48 hours',
      (a.local_start AT TIME ZONE 'UTC')+interval '48 hours',interval '6 hours') sample
    ) candidates WHERE candidate AT TIME ZONE a.time_zone=a.local_start HAVING count(*)=1) AS starts_at
    FROM history_archive_rows a
   ),
   history_clients AS MATERIALIZED (
    SELECT ${mappingKey} AS source_key,min(${valueAt('m','target_record_id')}) AS client_id
    FROM ${identifier(mapped.table)} m WHERE ${mapScope.join(' AND ')}
     AND ${valueAt('m','source_system')} IN ('yclients','test')
     AND ${valueAt('m','entity_kind')}='clients' AND ${valueAt('m','target_module')}='clients'
     AND ${mappingKey} ~ '^[a-f0-9]{64}$' AND ${valueAt('m','target_record_id')} ~ '^[0-9]{1,20}$'
    GROUP BY ${mappingKey} HAVING count(DISTINCT ${valueAt('m','target_record_id')})=1
   ), history AS (
    SELECT ${valueAt('v','client_id')} AS client_id,${at} AS starts_at,
     COALESCE(${valueAt('s','counts_as_attended')} IN ('true','1'),FALSE) AS attended,
     COALESCE(${valueAt('s','code')}='no_show',FALSE) AS no_show,
     (${valueAt('s','occupies_slot')} IN ('true','1') AND COALESCE(${valueAt('s','is_terminal')} NOT IN ('true','1'),TRUE) AND COALESCE(${valueAt('s','counts_as_attended')} NOT IN ('true','1'),TRUE)) AS upcoming
    FROM history_visits v JOIN history_states s ON s.id::text=${valueAt('v','state_id')} AND ${valueAt('s','entity_kind')}='visit'
    UNION ALL
    SELECT COALESCE(NULLIF((${correction})->>'clientId',''),mapping.client_id),a.starts_at,COALESCE(a.source_status='клиент пришел',FALSE),COALESCE(a.source_status='клиент не пришел',FALSE),COALESCE(a.source_status IN ('ожидание клиента','клиент подтвердил'),FALSE)
    FROM history_archive_times a LEFT JOIN history_clients mapping ON mapping.source_key=${archiveKey}
    WHERE (NULLIF((${correction})->>'clientId','') ~ '^[0-9]{1,20}$' OR (NULLIF((${correction})->>'clientId','') IS NULL AND ${valueAt('a','review_state')}='client_candidate' AND mapping.client_id IS NOT NULL))

   )
  SELECT CASE WHEN client_id ~ '^[0-9]{1,20}$' THEN client_id::numeric END FROM history WHERE client_id ~ '^[0-9]{1,20}$' GROUP BY client_id HAVING ${conditions.join(' AND ')}
 )`;
}
export function buildReadSource(tx,actor,handle,query,{recordID,includeRepresentedSources=false}={}){
 requireThat(handle!=='certificate_source_snapshots'||actor.superuser,'CERTIFICATE_PRIVATE_FORBIDDEN','Раздел недоступен',403);
 if(handle==='cash_accounts'&&!canReadFinanceOverview(actor)&&[query.sort,...query.filters.map(f=>f.field),...query.ranges.map(f=>f.field)].some(field=>cashPrivateFields.has(field)))requireFinanceOverview(actor);
 const builder=sqlBuilder(),module=tx.module(handle),predicates=accessPredicates(tx,actor,handle,'r',builder);
 if(handle==='legacy_visits'&&recordID===undefined&&!includeRepresentedSources)predicates.push(`NULLIF(${valueAt('r','visit_id')},'') IS NULL`);
 if(recordID!==undefined){requireThat(/^\d+$/.test(recordID),'INVALID_ID','Неверный идентификатор');predicates.push(`r.id=${builder.param(recordID)}::numeric`);}
 if(query.ids)predicates.push(`r.id=ANY(${builder.param(query.ids)}::bigint[])`);
 if(query.clientSourceKeys)predicates.push(`((${archiveClient('r')} IS NULL AND ${valueAt('r','review_state')}='client_candidate' AND ${valueAt('r','client_source_key')}=ANY(${builder.param(query.clientSourceKeys)}::text[])) OR ${archiveClient('r')}=${builder.param(query.confirmedClientId)})`);
 for(const {field,value}of query.filters){
  if(field==='pipeline_code'&&handle==='leads'){
   const states=tx.module('lifecycle_states');
   predicates.push(`EXISTS (SELECT 1 FROM ${identifier(states.table)} pipeline_stage WHERE pipeline_stage.rel_namespace=${builder.param(String(tx.registry.namespaceID))} AND pipeline_stage.rel_module=${builder.param(String(states.moduleID))} AND pipeline_stage.deleted_at IS NULL AND ${valueAt('pipeline_stage','network_id')}=${builder.param(actor.networkId)} AND ${valueAt('pipeline_stage','entity_kind')}='lead' AND pipeline_stage.id::text=${valueAt('r','stage_id')} AND COALESCE(NULLIF(${valueAt('pipeline_stage','pipeline_code')},''),'default')=${builder.param(value)})`);
  }else if(field.startsWith('search.'))predicates.push(personSearch(tx,actor,handle,value,builder,field.slice(7)));
  else if(field==='client_candidate_id'){
   requireThat(false,'UNRESOLVED_CLIENT_FILTER','Фильтр клиента не подготовлен',500);
  }
  else if(field==='scope_json.purpose')predicates.push(`(${jsonAt('r','scope_json')})->>'purpose'=${builder.param(value)}`);
  else if(field==='scope_json.branchId')predicates.push(`((${jsonAt('r','scope_json')})->'branchIds') ? ${builder.param(value)}`);
  else predicates.push(`${handle==='legacy_visits'&&['starts_at_local','visit_date_local','status'].includes(field)?typedValue(handle,'r',field):valueAt('r',field)}=${builder.param(value)}`);
 }
 for(const {field,bound,value,type}of query.ranges)predicates.push(`(${typedValue(handle,'r',field)}) ${bound==='from'?'>=':'<'} ${builder.param(value)}::${type==='D'?'date':'timestamptz'}`);
 if(query.q)predicates.push(textSearch(tx,actor,handle,query.q,builder));
 if(query.visitHistory||query.withoutFuture){
  requireThat(handle==='clients','INVALID_QUERY_FIELD','Фильтр истории доступен только для клиентов',422);
  predicates.push(clientHistoryPredicate(tx,actor,query,builder));
 }
 return {sql:`SELECT r.* FROM ${identifier(module.table)} r WHERE ${predicates.join(' AND ')}`,args:builder.args};
}
export function buildReadQuery(tx,actor,handle,query,{recordID}={}){
 const source=buildReadSource(tx,actor,handle,query,{recordID});
 const builder=sqlBuilder();builder.args.push(...source.args);
 if(recordID!==undefined)return source;
 if(query.pagination==='cursor'){
  const sort=`(${typedValue(handle,'r',query.sort)})`,direction=query.direction.toUpperCase(),idOrder=query.sort==='recordID'?'':`, r.id ${direction}`;
  const cursor=decodeReadCursor(tx,actor,handle,query);
  let after='';
  if(cursor){
   const id=builder.param(cursor.id),idAfter=`r.id ${query.direction==='asc'?'>':'<'} ${id}::bigint`;
   if(cursor.value===null)after=`WHERE ${sort} IS NULL AND ${idAfter}`;
   else{
    const type=sortType(handle,query.sort),value=builder.param(cursor.value),sortAfter=`${sort} ${query.direction==='asc'?'>':'<'} ${value}::${type}`;
    after=`WHERE (${sort} IS NULL OR ${sortAfter} OR (${sort} = ${value}::${type} AND ${idAfter}))`;
   }
  }
  const limit=builder.param(query.limit+1);
  return{sql:`WITH visible AS NOT MATERIALIZED (${source.sql}) SELECT r.*, ${sort}::text AS __cursor_value FROM visible r ${after} ORDER BY ${sort} ${direction} NULLS LAST${idOrder} LIMIT ${limit}`,args:builder.args};
 }
 const order=alias=>`(${typedValue(handle,alias,query.sort)}) ${query.direction.toUpperCase()} NULLS LAST${query.sort==='recordID'?'':`, ${alias}.id ${query.direction.toUpperCase()}`}`;
 const limit=builder.param(query.limit),offset=builder.param(query.offset);
 // Both the count and page use one statement snapshot. Only the requested page
 // crosses the database boundary; COUNT has no arbitrary pre-pagination cap.
 const materialization=query.visitHistory||query.withoutFuture?'MATERIALIZED':'NOT MATERIALIZED';
 return{sql:`WITH visible AS ${materialization} (${source.sql}) SELECT counts.total, page.* FROM (SELECT count(*)::text AS total FROM visible) counts LEFT JOIN LATERAL (SELECT r.* FROM visible r ORDER BY ${order('r')} LIMIT ${limit} OFFSET ${offset}) page ON TRUE ORDER BY ${order('page')}`,args:builder.args};
}
function sortType(handle,field){
 const type=Object.hasOwn(systemFields,field)?systemFields[field].type:publicField(handle,field).logical_type;
 return ['M','P','N','Q'].includes(type)?'numeric':type==='T'?'timestamptz':type==='D'?'date':'text';
}
function readCursorScope(tx,actor,handle,query){
 return digest({...(query.visitHistory||query.withoutFuture?{clientHistory:{visitHistory:query.visitHistory??null,withoutFuture:query.withoutFuture??false}}:{}),version:1,namespace:tx.registry.namespaceID,module:tx.module(handle).moduleID,handle,actor:actor.id,network:actor.networkId,employee:actor.employeeId,branches:[...actor.branches].sort(),scopeDate:actor.scopeDate??null,roles:[...(actor.roleIds??[])].sort(),superuser:actor.superuser,policy:readPolicy(actor,handle),projection:query.projection??null,q:query.q,sort:query.sort,direction:query.direction,limit:query.limit,ids:query.ids?.toSorted()??null,filters:query.filters.toSorted((a,b)=>a.field.localeCompare(b.field)||a.value.localeCompare(b.value)),ranges:query.ranges.toSorted((a,b)=>a.field.localeCompare(b.field)||a.bound.localeCompare(b.bound)),clientSourceKeys:query.clientSourceKeys?.toSorted()??null,confirmedClientId:query.confirmedClientId??null});
}
function decodeReadCursor(tx,actor,handle,query){
 if(query.cursor===null)return null;
 let cursor;try{cursor=JSON.parse(Buffer.from(query.cursor,'base64url').toString('utf8'));}catch{requireThat(false,'INVALID_CURSOR','Некорректная страница списка',422);}
 const type=sortType(handle,query.sort),value=cursor?.value;
 const validValue=value===null||typeof value==='string'&&value.length<=2000&&(
  type==='numeric'?/^(?:-?\d+(?:\.\d+)?|NaN|-?Infinity)$/.test(value):
  type==='date'?/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(`${value}T00:00:00Z`))&&new Date(`${value}T00:00:00Z`).toISOString().slice(0,10)===value:
  type==='timestamptz'?Number.isFinite(Date.parse(value))||['infinity','-infinity'].includes(value):true
 );
 requireThat(cursor&&cursor.version===1&&cursor.scope===readCursorScope(tx,actor,handle,query)&&typeof cursor.id==='string'&&/^\d{1,20}$/.test(cursor.id)&&BigInt(cursor.id)<=9223372036854775807n&&validValue,'INVALID_CURSOR','Страница списка больше не соответствует фильтру или области доступа',422);
 return cursor;
}
function encodeReadCursor(tx,actor,handle,query,row){
 return Buffer.from(JSON.stringify({version:1,scope:readCursorScope(tx,actor,handle,query),value:row.__cursor_value,id:String(row.id)})).toString('base64url');
}
export async function resolveArchiveClientFilter(tx,actor,handle,query){
 const source=query.filters.find(filter=>filter.field==='client_candidate_id');
 if(!source)return query;
 requireThat(handle==='legacy_visits','INVALID_QUERY_FIELD','Поле недоступно для фильтрации',422);
 const clientSource=buildReadSource(tx,actor,'clients',{ids:null,filters:[],ranges:[],q:''},{recordID:source.value});
 const visible=filterRecords(actor,'clients',(await tx.query(clientSource.sql,clientSource.args)).rows.map(row=>decode('clients',row)));
 requireThat(visible.length===1,'NOT_FOUND','Клиент не найден',404);
 const mapped=tx.module('external_ids');
 const result=await tx.query(`SELECT ${valueAt('m','external_id')} AS source_key FROM ${identifier(mapped.table)} m WHERE m.rel_module=$1 AND m.rel_namespace=$2 AND m.deleted_at IS NULL AND ${valueAt('m','network_id')}=$3 AND ${valueAt('m','entity_kind')}='clients' AND ${valueAt('m','target_module')}='clients' AND ${valueAt('m','source_system')} IN ('yclients','test') GROUP BY ${valueAt('m','external_id')} HAVING count(DISTINCT ${valueAt('m','target_record_id')})=1 AND min(${valueAt('m','target_record_id')})=$4`,[String(mapped.moduleID),String(tx.registry.namespaceID),actor.networkId,source.value]);
 const keys=[...new Set(result.rows.map(row=>row.source_key).filter(key=>/^[a-f0-9]{64}$/.test(key??'')))];
 requireThat(keys.length<=1000,'RESULT_TOO_LARGE','Уточните историю клиента',422);
 return {...query,filters:query.filters.filter(filter=>filter!==source),clientSourceKeys:keys,confirmedClientId:source.value};
}
async function withClientCandidates(tx,actor,handle,records){
 if(handle!=='legacy_visits'||!records.length)return records;
 try{readPolicy(actor,'clients');}catch(error){
  if(error instanceof DomainError&&error.status===403)return records.map(row=>projectLegacySource(projectLegacyVisit(row),actor));
  throw error;
 }
 const keys=[...new Set(records.filter(row=>row.review_state==='client_candidate')
  .map(row=>row.client_source_key).filter(key=>/^[a-f0-9]{64}$/.test(key??'')))];
 let mappedRows=[];
 if(keys.length){
  const mapped=tx.module('external_ids');
  const result=await tx.query(`SELECT ${valueAt('m','external_id')} AS source_key, ${valueAt('m','target_record_id')} AS client_id FROM ${identifier(mapped.table)} m WHERE m.rel_module=$1 AND m.rel_namespace=$2 AND m.deleted_at IS NULL AND ${valueAt('m','network_id')}=$3 AND ${valueAt('m','entity_kind')}='clients' AND ${valueAt('m','target_module')}='clients' AND ${valueAt('m','source_system')} IN ('yclients','test') AND ${valueAt('m','external_id')}=ANY($4::text[])`,[String(mapped.moduleID),String(tx.registry.namespaceID),actor.networkId,keys]);
  mappedRows=result.rows;
 }
 const candidateIds=new Map();
 const ambiguous=new Set();
 for(const row of mappedRows){
  if(!/^\d+$/.test(row.client_id??''))continue;
  const prior=candidateIds.get(row.source_key);
  if(prior&&prior!==row.client_id)ambiguous.add(row.source_key);
  candidateIds.set(row.source_key,prior??row.client_id);
 }
 for(const key of ambiguous)candidateIds.delete(key);
 const ids=[...new Set([...candidateIds.values(),...records.map(row=>row.operator_correction_json?.clientId)].filter(id=>/^\d+$/.test(id??'')))];
 const visible=new Set();
 for(let i=0;i<ids.length;i+=100){
  const query={ids:ids.slice(i,i+100),filters:[],ranges:[],q:''};
  const {sql,args}=buildReadSource(tx,actor,'clients',query);
  for(const row of filterRecords(actor,'clients',(await tx.query(sql,args)).rows.map(row=>decode('clients',row))))visible.add(row.recordID);
 }
 return records.map(row=>{
  const id=candidateIds.get(row.client_source_key);
  return projectLegacySource(projectLegacyVisit(id&&visible.has(id)?{...row,client_candidate_id:id}:row,visible),actor);
 });
}
export async function withEmployeeCandidates(tx,actor,handle,records,{loadIdentityContext=loadSourceEmployeeIdentityContext}={}){
 if(handle!=='legacy_visits'||!records.length)return records;
 const clean=records.map(row=>{const copy={...row};delete copy.employee_candidate_id;return copy;});
 try{readPolicy(actor,'employees');}catch(error){
  if(error instanceof DomainError&&error.status===403)return clean;
  throw error;
 }
 const context=await loadIdentityContext(tx);
 if(context.truncated)return clean;
 const resolved=clean.map(row=>{
  const branchEmployeeIds=new Set(context.assignments.filter(assignment=>assignment.branch_id===row.branch_id).map(assignment=>assignment.employee_id));
  return resolveEmployeeIdentity({employees:context.employees,branchEmployeeIds,
   rawName:row.operator_correction_json?.employeeName??row.effective_employee_name??row.employee_name,
   verifiedAliases:context.aliases.get(row.branch_id)??[]}).employee?.recordID;
 });
 const ids=[...new Set(resolved.filter(Boolean))],visible=new Set();
 for(let i=0;i<ids.length;i+=100){
  const {sql,args}=buildReadSource(tx,actor,'employees',{ids:ids.slice(i,i+100),filters:[],ranges:[],q:''});
  for(const row of filterRecords(actor,'employees',(await tx.query(sql,args)).rows.map(row=>decode('employees',row))))visible.add(row.recordID);
 }
 return clean.map((row,index)=>resolved[index]&&visible.has(resolved[index])?{...row,employee_candidate_id:resolved[index]}:row);
}
export async function readRecords(tx,actor,handle,params){
 const query=await resolveArchiveClientFilter(tx,actor,handle,parseReadQuery(handle,params));
 requireFinanceReadScope(actor,handle,query);
 const {sql,args}=buildReadQuery(tx,actor,handle,query),result=await tx.query(sql,args);
 const pageRows=query.pagination==='cursor'?result.rows.slice(0,query.limit):result.rows.filter(row=>row.id!==null);
 const rows=pageRows.map(row=>decode(handle,row)),records=filterRecords(actor,handle,rows);
 requireThat(rows.length===records.length,'READ_SCOPE_MISMATCH','Не удалось подтвердить область доступа',500);
 const projected=query.projection==='calendar_services'?await withCalendarServices(tx,actor,records):
  await withEmployeeCandidates(tx,actor,handle,await withClientCandidates(tx,actor,handle,records));
 if(query.pagination==='cursor')return{records:projected,limit:query.limit,hasMore:result.rows.length>query.limit,nextCursor:result.rows.length>query.limit?encodeReadCursor(tx,actor,handle,query,pageRows.at(-1)):null};
 const total=Number(result.rows[0].total);requireThat(Number.isSafeInteger(total),'RESULT_TOO_LARGE','Уточните фильтр выборки',422);
 return{records:projected,total,offset:query.offset,limit:query.limit};
}
export async function readRecord(tx,actor,handle,recordID){
 const query=parseReadQuery(handle),{sql,args}=buildReadQuery(tx,actor,handle,query,{recordID});
 const records=filterRecords(actor,handle,(await tx.query(sql,args)).rows.map(row=>decode(handle,row)));
 requireThat(records.length,'NOT_FOUND','Запись не найдена',404);return (await withEmployeeCandidates(tx,actor,handle,await withClientCandidates(tx,actor,handle,records)))[0];
}
