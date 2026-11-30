import {certificatePublicProjection} from './finance/certificate-private-receiver.mjs';
import pg from 'pg';
import {createHash} from 'node:crypto';
import {definitions,readRegistry,settings} from './config.mjs';
import {DomainError,requireThat} from './errors.mjs';
import {integer,stable} from './math.mjs';
import {isSourceScopedProduct} from './access/auth.mjs';
const {Pool}=pg;
pg.types.setTypeParser(20,x=>x);
export const identifier=s=>{requireThat(/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(s),'INVALID_IDENTIFIER','Недопустимое имя');return '"'+s+'"';};
export const digest=value=>createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
// A freshly authenticated widget session is invocation context, not a change
// to the customer's immutable booking intent. Receipt replay must survive a
// renewed session; new executions still check this context in the handler.
export function commandDigest(code,request){
 const value={...request};
 if(code==='WF-04'&&value.mode==='public_booking')delete value.phoneSessionHash;
 return digest({code,request:value});
}
/** Publication and every component write share the existing version-family lock.
 * Check both parents when moving a child; employee assignments are not children. */
export async function guardMotivationComponentMutation(tx,{recordId,values={}}={}){
 requireThat(tx.networkId,'NETWORK_REQUIRED','Укажите сеть');
 await tx.lock(`policy:${tx.networkId}:motivation_schemes`);
 const current=recordId?await tx.get('motivation_components',recordId,{lock:true}):null;
 const parents=[...new Set([current?.scheme_id,Object.hasOwn(values,'scheme_id')?values.scheme_id:current?.scheme_id].filter(id=>id!==undefined))].sort();
 requireThat(parents.length&&parents.every(id=>id!==null&&id!==''),'REQUIRED_FIELD','Укажите схему компонента');
 for(const id of parents){const parent=await tx.get('motivation_schemes',id,{lock:true});requireThat(parent.publication_state==='draft','POLICY_IMMUTABLE','Компоненты опубликованной схемы неизменяемы',409,{schemeId:id});}
 return current;
}
export function decodeValue(field,raw) {
  const multi=field.multi||field.logical_type?.startsWith('RS:')||field.logical_type==='FS';
  const one=v=>{if(v==null)return null;if(field.logical_type==='B')return v===true||v==='true'||v==='1'||v===1;if(field.logical_type==='J'){if(typeof v==='object')return v;try{return JSON.parse(v);}catch{return v;}}return String(v);};
  if(multi)return(raw??[]).map(one);
  return one(Array.isArray(raw)?raw[0]:raw);
}
export function decode(module,row) {
  const values={};for(const f of definitions[module].fields){const v=decodeValue(f,row.values?.[f.name]);if(v!==null&&v!==undefined)values[f.name]=v;}
  return {recordID:String(row.id),module,revision:Number(row.revision??0),createdAt:row.created_at?.toISOString?.()??row.created_at,updatedAt:row.updated_at?.toISOString?.()??row.updated_at,ownedBy:String(row.owned_by??0),_branchIds:row.meta?.epilaniyaBranchIds??[],...values};
}
export function encode(module,data) {
  const values={};for(const f of definitions[module].fields){const value=data[f.name];if(value==null||value==='')continue;
    const multi=f.multi||f.logical_type.startsWith('RS:')||f.logical_type==='FS';const vv=multi?value:[value];requireThat(Array.isArray(vv),'INVALID_FIELD',`Поле ${f.name}: ожидается список`);
    values[f.name]=vv.map(v=>f.logical_type==='J'?JSON.stringify(stable(v)):f.logical_type==='B'?(v===true||v==='true'||v==='1') : String(v));
  }return values;
}
export class Database {
  constructor({dsn=settings().database,registry=readRegistry()}={}) {requireThat(dsn,'DATABASE_NOT_CONFIGURED','Не настроена база данных',503);this.dsn=dsn;this.pool=new Pool({connectionString:dsn,max:8,application_name:'epilaniya-domain'});this.registry=registry;}
  outsideTransaction(sql,args=[]){this.controlPool??=new Pool({connectionString:this.dsn,max:2,application_name:'epilaniya-access-outbox'});return this.controlPool.query(sql,args);}
  async close(){await Promise.all([this.pool.end(),this.controlPool?.end()]);}
  async transaction(fn,{actorId='0',networkId=null,isolation='read committed',serializeKey=null}={}) {
    requireThat(['read committed','repeatable read'].includes(isolation),'INVALID_ISOLATION','Неизвестный уровень изоляции',500);
    const keys=Array.isArray(serializeKey)?serializeKey:serializeKey?[serializeKey]:[];
    requireThat(keys.every(key=>typeof key==='string'&&key.length>0)&&new Set(keys).size===keys.length,'INVALID_SERIALIZATION_KEYS','Неверные ключи сериализации',500);
    const client=await this.pool.connect(),sessionLocks=[];let destroy=false;
    try{
      // Acquire the report mutex before its MVCC snapshot. Waiting inside a
      // repeatable-read transaction would miss a just-activated prior run.
      for(const key of keys){await client.query('SELECT pg_advisory_lock(hashtextextended($1,0))',[key]);sessionLocks.push(key);}
      await client.query('BEGIN ISOLATION LEVEL '+isolation.toUpperCase());
      const tx=new Transaction(client,this.registry,{actorId,networkId,isolation});const result=await fn(tx);await client.query('COMMIT');return result;
    }catch(e){await client.query('ROLLBACK');throw e;}
    finally{for(const key of sessionLocks.reverse())try{await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[key]);}catch{destroy=true;}client.release(destroy);}
  }
}
export class Transaction {
  constructor(client,registry,{actorId='0',networkId=null,isolation='read committed'}={}){this.client=client;this.registry=registry;this.isolation=isolation;this.actorId=String(actorId);this.networkId=networkId&&String(networkId);this.operationId=null;}
  query(sql,args=[]){return this.client.query(sql,args);}
  module(handle){const definition=definitions[handle],mapped=this.registry.modules?.[handle];requireThat(definition&&mapped,'UNKNOWN_MODULE','Неизвестная сущность',404);return{definition,...mapped,table:mapped.table||'compose_record'};}
  async lock(key){await this.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[String(key)]);}
  async id(){return(await this.query("SELECT nextval('epilaniya_record_id_seq')::text AS id")).rows[0].id;}
  async accessMeta(handle,data){
    // Spend eligibility never grants native access to the original buyer.
    // Source writer currently has no verified native-read branch: empty scope
    // is intentional. A future reviewed writer may set the existing branch_id.
    if(handle==='client_products'&&data.certificate_source_snapshot_id){const id=data.branch_id;return{epilaniyaBranchIds:typeof id==='string'&&/^[1-9][0-9]*$/.test(id)&&BigInt(id)<=9223372036854775807n?[id]:[]};}
    if(handle==='certificate_source_snapshots'){const ids=data.allowed_branch_ids??[];requireThat(Array.isArray(ids)&&ids.every(id=>typeof id==='string'&&/^[1-9][0-9]*$/.test(id))&&new Set(ids).size===ids.length,'CERTIFICATE_SOURCE_RECONCILIATION_REQUIRED','Не определена область сертификата',409);return{epilaniyaBranchIds:[...ids].sort()};}
    if(handle==='certificate_allocations'){const due=await this.get('receivables',data.receivable_id);requireThat(due.client_id===data.client_id&&due.origin_branch_id===data.branch_id,'CERTIFICATE_SCOPE_INVALID','Неверная область зачёта',409);return{epilaniyaBranchIds:[String(due.origin_branch_id)]};}
    if(handle==='client_products'&&data.source_snapshot_id!=null){
      requireThat(isSourceScopedProduct({...data,module:handle})&&typeof data.branch_id==='string'&&/^[1-9][0-9]*$/.test(data.branch_id),'SOURCE_OPENING_INVALID','Не определён филиал исходного продукта',409);
      const ids=data.allowed_branch_ids;
      requireThat(Array.isArray(ids)&&ids.length>0&&ids.every(id=>typeof id==='string'&&/^[1-9][0-9]*$/.test(id))&&new Set(ids).size===ids.length,'SOURCE_OPENING_INVALID','Не определены разрешённые филиалы исходного продукта',409);
      return{epilaniyaBranchIds:[...ids].sort()};
    }
    if(handle==='source_package_snapshots'){
      requireThat(typeof data.branch_id==='string'&&/^[1-9][0-9]*$/.test(data.branch_id),'SOURCE_OPENING_INVALID','Не определён филиал исходного экземпляра',409);
      const ids=data.rules_json?.rulesVerified===true?data.rules_json.allowedBranchIds:[data.branch_id];
      requireThat(Array.isArray(ids)&&ids.length>0&&ids.every(id=>typeof id==='string'&&/^[1-9][0-9]*$/.test(id))&&new Set(ids).size===ids.length,'SOURCE_OPENING_INVALID','Не определена область исходного экземпляра',409);
      return{epilaniyaBranchIds:[...ids].sort()};
    }
    if(handle==='call_analyses'){
      const call=await this.get('calls',data.call_id);
      requireThat(call.branch_id,'CALL_BRANCH_REQUIRED','Не определён филиал исходного звонка',409);
      return{epilaniyaBranchIds:[String(call.branch_id)]};
    }
    const branches=['branch_id','origin_branch_id','cash_branch_id'].filter(k=>data[k]).map(k=>String(data[k]));
    if(!branches.length){const parentFields=new Set(['sale_id','visit_id','refund_id','money_movement_id','receivable_id','sale_item_id','visit_item_id','client_product_id','client_product_unit_id','unit_id','service_delivery_id','payment_intent_id','expense_id']);
      for(const f of definitions[handle].fields){if(!parentFields.has(f.name)||!f.reference||!data[f.name])continue;const parent=await this.get(f.reference,data[f.name]);branches.push(...(parent._branchIds??[]),...['branch_id','origin_branch_id','cash_branch_id'].filter(k=>parent[k]).map(k=>String(parent[k])));}
    }
    return{epilaniyaBranchIds:[...new Set(branches)].sort()};
  }
  async get(handle,id,{lock=false,optional=false,scope=true}={}){const m=this.module(handle);requireThat(/^\d+$/.test(String(id)),'INVALID_ID','Неверный идентификатор');const result=await this.query(`SELECT * FROM ${identifier(m.table)} WHERE id=$1 AND rel_module=$2 AND rel_namespace=$3 AND deleted_at IS NULL ${lock?(lock==='share'?'FOR SHARE':'FOR UPDATE'+(lock==='nowait'?' NOWAIT':'')):''}`,[String(id),String(m.moduleID),String(this.registry.namespaceID)]);const r=result.rows[0]?decode(handle,result.rows[0]):null;if(!r){if(optional)return null;throw new DomainError('NOT_FOUND','Запись не найдена',404,{module:handle,id:String(id)});}if(scope&&handle!=='networks'&&this.networkId)requireThat(r.network_id===this.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);return r;}
  // Closed permanent-identity projection: include deleted/archived rows only
  // for certificate import fences. Ordinary get/list visibility is unchanged.
  async permanentCertificateRecords(handle,where){
    const keys={certificate_source_snapshots:['source_tenant','source_instance_id'],external_ids:['source_system','source_tenant','entity_kind','external_id'],client_products:['certificate_source_snapshot_id'],client_product_units:['client_product_id']}[handle];
    requireThat(keys&&Object.keys(where).length===keys.length&&keys.every(k=>Object.hasOwn(where,k)),'CERTIFICATE_SOURCE_RECONCILIATION_REQUIRED','Недопустимая проверка идентичности',409);
    const m=this.module(handle),args=[String(m.moduleID),String(this.registry.namespaceID),this.networkId];
    const filters=['rel_module=$1','rel_namespace=$2',`"values"->'network_id'->>0=$3`];
    for(const key of keys){args.push(String(where[key]));filters.push(`"values"->'${key}'->>0=$${args.length}`);}
    const rows=(await this.query(`SELECT * FROM ${identifier(m.table)} WHERE ${filters.join(' AND ')} ORDER BY id LIMIT 2 FOR UPDATE`,args)).rows;
    return rows.map(r=>({...decode(handle,r),_retired:r.deleted_at!=null||r.archived_at!=null||r.meta?.epilaniyaArchived===true}));
  }
  async findAutomationSendJobs(eventId){
    requireThat(this.networkId&&/^\d+$/.test(String(eventId)),'INVALID_ID','Неверный идентификатор события');
    const m=this.module('scheduled_actions');
    const result=await this.query(`SELECT id::text AS id FROM ${identifier(m.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL AND "values"->'network_id'->>0=$3 AND "values"->'action_code'->>0='lead_automation' AND CASE WHEN pg_input_is_valid("values"->'payload_json'->>0,'jsonb') THEN (("values"->'payload_json'->>0)::jsonb #>> '{send,eventId}')=$4 ELSE false END ORDER BY id LIMIT 2`,[String(m.moduleID),String(this.registry.namespaceID),this.networkId,String(eventId)]);
    return result.rows.map(row=>String(row.id));
  }
  async list(handle,{where={},limit=1000,includeDeleted=false,order='id',descending=false,scope=true}={}){const m=this.module(handle);const args=[String(m.moduleID),String(this.registry.namespaceID)];const filters=['rel_module=$1','rel_namespace=$2'];if(!includeDeleted)filters.push('deleted_at IS NULL');if(scope&&handle!=='networks'&&this.networkId)where={...where,network_id:this.networkId};const fs=new Set(m.definition.fields.map(f=>f.name));for(const [key,value]of Object.entries(where)){requireThat(fs.has(key),'UNKNOWN_FIELD',`Неизвестное поле ${key}`);if(value===null)filters.push(`("values"->${'\''+key+'\''}->>0 IS NULL)`);else{args.push(String(value));filters.push(`"values"->'${key}'->>0=$${args.length}`);}}
    requireThat(['id','created_at','updated_at'].includes(order),'INVALID_SORT','Неверная сортировка');args.push(Math.min(Math.max(Number(limit)||1000,1),100000));const result=await this.query(`SELECT * FROM ${identifier(m.table)} WHERE ${filters.join(' AND ')} ORDER BY ${identifier(order)} ${descending?'DESC':'ASC'} LIMIT $${args.length}`,args);return result.rows.map(r=>decode(handle,r));}
  async validate(handle,data,{partial=false,system=false}={}) {const m=this.module(handle);const known=new Set(m.definition.fields.map(f=>f.name));for(const key of Object.keys(data))requireThat(known.has(key),'UNKNOWN_FIELD',`Поле ${key} не определено`,422,{field:key});
    if(!partial&&handle==='client_products'){
      if(data.kind==='certificate')requireThat(data.code==null&&this.certificateRuntime?.codec,'CERTIFICATE_PRIVATE_UNAVAILABLE','Приватная идентичность сертификата недоступна',409);
      else requireThat(data.code!==undefined&&data.code!==null&&data.code!=='','REQUIRED_FIELD','Заполните код продукта',422);
    }
    if(!partial&&handle==='import_runs'){
      if(data.mode==='certificate_source_opening')requireThat((data.source_files==null||Array.isArray(data.source_files)&&!data.source_files.length)&&this.certificateSourceBatch&&digest(data.source_checksums_json)===digest(this.certificateSourceBatch)&&Object.keys(data.source_checksums_json).length===3,'CERTIFICATE_SOURCE_PACKET_UNAVAILABLE','Пакет источника требует проверки',409);
      else requireThat(Array.isArray(data.source_files)&&data.source_files.length>0,'REQUIRED_FIELD','Укажите исходные файлы',422);
    }
    if(handle==='payroll_lines'&&!partial){
      const p=data.parameters_snapshot_json;
      requireThat(Boolean(data.component_id)||(p?.calculationMode==='yclients_v1'&&/^\d+$/.test(p.rule?.recordID??'')&&p.rule?.rule_json?.format==='yclients_v1'&&p.assignment?.employee_id===data.employee_id&&p.assignment?.branch_id===data.branch_id&&/^\d{4}-\d{2}-\d{2}$/.test(p.workDate??'')&&Array.isArray(p.sources)&&p.sources.some(source=>source.entity===data.source_entity&&source.id===data.source_record_id)),
        'PAYROLL_BASIS_REQUIRED','Начислению нужен компонент либо полное основание по правилу YCLIENTS',422);
    }
    for(const f of m.definition.fields){const v=data[f.name];if(!partial&&f.required)requireThat(v!==undefined&&v!==null&&v!==''&&(f.logical_type==='J'||!Array.isArray(v)||v.length>0),'REQUIRED_FIELD',`Заполните «${f.label}»`,422,{field:f.name});if(v==null||v==='')continue;
      if(!system&&f.read_only)throw new DomainError('READ_ONLY_FIELD',`Поле «${f.label}» изменяется сервером`,403,{field:f.name});
      if(['M','P','N'].includes(f.logical_type))integer(v,f.name);
      if(f.logical_type==='P')requireThat(integer(v)>=0n&&integer(v)<=10000n,'INVALID_PERCENT',`Поле ${f.label}: от 0 до 100%`);
      if(f.logical_type==='Q')requireThat(/^-?\d+(\.\d{1,4})?$/.test(String(v)),'INVALID_QUANTITY',`Поле ${f.label}: до 4 знаков после запятой`);
      if(f.logical_type==='B')requireThat(typeof v==='boolean','INVALID_BOOLEAN',`Поле ${f.label}: требуется логическое значение`);
      if(f.logical_type==='J')requireThat(typeof v==='object'&&v!==null,'INVALID_JSON',`Поле ${f.label}: требуется объект или список`);
      if(f.enum)requireThat(Object.hasOwn(f.options,String(v)),'INVALID_OPTION',`Недопустимое значение ${f.label}`);
      if(f.logical_type==='T'||f.logical_type==='D')requireThat(!Number.isNaN(Date.parse(v)),'INVALID_DATE',`Поле ${f.label}: неверная дата`);
      if(f.reference){const multi=f.multi||f.logical_type.startsWith('RS:');for(const ref of multi?v:[v]){const rr=await this.get(f.reference,ref);if(this.networkId&&f.reference==='networks')requireThat(rr.recordID===this.networkId,'NETWORK_FORBIDDEN','Неверная сеть',403);}}
      if(f.logical_type==='U'){const user=await this.query('SELECT id FROM users WHERE id=$1 AND deleted_at IS NULL AND suspended_at IS NULL',[String(v)]);requireThat(user.rowCount>0,'INVALID_USER','Пользователь не найден или отключён');}
    }
    return data;
  }
  async create(handle,data,{system=true,id=null,audit=false}={}){if(handle==='motivation_components')await guardMotivationComponentMutation(this,{values:data});const m=this.module(handle);data={...data};if(handle!=='networks'&&this.networkId){requireThat(!data.network_id||String(data.network_id)===this.networkId,'NETWORK_FORBIDDEN','Неверная сеть',403);data.network_id=this.networkId;}await this.validate(handle,data,{system});id=id||await this.id();const record=await this.query(`INSERT INTO ${identifier(m.table)} (id,rel_module,rel_namespace,revision,meta,owned_by,created_at,created_by,"values") VALUES ($1,$2,$3,1,$6::jsonb,$4,now(),$4,$5::jsonb) RETURNING *`,[String(id),String(m.moduleID),String(this.registry.namespaceID),this.actorId,JSON.stringify(encode(handle,data)),JSON.stringify(await this.accessMeta(handle,data))]);const r=decode(handle,record.rows[0]);if(audit)await this.audit(handle,r.recordID,'create',null,r);return r;}
  async update(handle,id,patch,{expectedRevision=null,system=true,audit=false}={}){const m=this.module(handle),old=handle==='motivation_components'?await guardMotivationComponentMutation(this,{recordId:id,values:patch}):await this.get(handle,id,{lock:true});if(expectedRevision!==null)requireThat(Number(expectedRevision)===old.revision,'REVISION_CONFLICT','Запись уже изменена; обновите данные',409,{expected:expectedRevision,actual:old.revision});await this.validate(handle,patch,{partial:true,system});if(patch.network_id!==undefined)requireThat(patch.network_id===old.network_id,'NETWORK_IMMUTABLE','Принадлежность сети неизменяема');const data={};for(const f of m.definition.fields)data[f.name]=Object.hasOwn(patch,f.name)?patch[f.name]:old[f.name];await this.validate(handle,data,{system:true});const q=await this.query(`UPDATE ${identifier(m.table)} SET "values"=$1::jsonb,revision=revision+1,updated_at=now(),updated_by=$2,meta=$5::jsonb WHERE id=$3 AND rel_module=$4 RETURNING *`,[JSON.stringify(encode(handle,data)),this.actorId,String(id),String(m.moduleID),JSON.stringify(await this.accessMeta(handle,data))]);const r=decode(handle,q.rows[0]);if(audit)await this.audit(handle,String(id),'update',old,r);return r;}
  async audit(handle,id,action,before,after,reason=''){if(handle==='audit_events')return;const scrub=x=>x==null?null:Object.fromEntries(Object.entries(x).filter(([k])=>!/(password|secret|token|authorization)/i.test(k)));return this.create('audit_events',{actor_id:this.actorId,entity_kind:handle,record_id:String(id),action_code:action,occurred_at:new Date().toISOString(),before_json:certificatePublicProjection(scrub(before)),after_json:certificatePublicProjection(scrub(after)),reason,operation_id:this.operationId,correlation_id:this.operationId||'configuration',source_system:'epilaniya-domain'});}
  async reverseUpdate(handle,id,patch,reason){const old=handle==='motivation_components'?await guardMotivationComponentMutation(this,{recordId:id,values:patch}):await this.get(handle,id,{lock:true});const r=await this.update(handle,id,patch);await this.audit(handle,id,'correct',old,r,reason);return r;}
  async retireDerived(handle,id,reason){if(handle==='motivation_components')await guardMotivationComponentMutation(this,{recordId:id});const m=this.module(handle);requireThat(m.definition.write_mode==='derived','IMMUTABLE_FACT','Разрешено убирать только пересчитываемые показатели');const old=await this.get(handle,id,{lock:true});await this.query(`UPDATE ${identifier(m.table)} SET deleted_at=now(),deleted_by=$1,revision=revision+1 WHERE id=$2 AND rel_module=$3`,[this.actorId,String(id),String(m.moduleID)]);await this.audit(handle,id,'recalculate',old,null,reason);}
}
