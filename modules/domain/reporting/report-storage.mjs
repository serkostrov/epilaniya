import {createHash} from 'node:crypto';
import {identifier} from '../store.mjs';
import {stable} from '../math.mjs';
import {requireThat} from '../errors.mjs';

export const REPORT_RESPONSE_LIMIT=500;
export async function ensureReportStorage(tx){
 await tx.query(`CREATE TABLE IF NOT EXISTS epilaniya_report_trace (
 network_id bigint NOT NULL,run_id bigint NOT NULL,policy_id bigint NOT NULL,
 source_entity text NOT NULL,source_record_id bigint NOT NULL,payload jsonb NOT NULL,
 PRIMARY KEY(network_id,run_id,policy_id,source_entity,source_record_id))`);
}

/** Transaction-local, indexed staging. PostgreSQL can spill sorts to disk; no
 * full-report result or raw-source array needs to cross the database boundary. */
export class ReportSpool {
 static async create(tx){
  tx.reportSpoolSequence=(tx.reportSpoolSequence??0)+1;
  const spool=new ReportSpool(tx,`epilaniya_report_work_${tx.reportSpoolSequence}`);
  await tx.query(`CREATE TEMPORARY TABLE ${spool.table} (ordinal bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,category text NOT NULL,entry_key text NOT NULL,sort_group integer NOT NULL,payload jsonb NOT NULL,record_id text,UNIQUE(category,entry_key)) ON COMMIT DROP`);
  await tx.query(`CREATE INDEX ON ${spool.table}(category,sort_group,ordinal)`);
  return spool;
 }
 constructor(tx,name){this.tx=tx;this.table=identifier(name);this.count=0;this.traceCount=0;this.sourceHash=createHash('sha256');}
 source(value){this.sourceHash.update(JSON.stringify(stable(value)));this.sourceHash.update('\n');}
 watermark(){return{format:'partitioned-report-v1',sha256:this.sourceHash.copy().digest('hex')};}
 async add(entries,{category='entry',key=row=>row.key}={}){
  let inserted=0;const sample=[];
  for(let offset=0;offset<entries.length;offset+=500){
   const batch=entries.slice(offset,offset+500).map(row=>({category,entry_key:key(row),sort_group:row.reverse_key?1:0,payload:row}));
   requireThat(batch.every(row=>typeof row.entry_key==='string'&&row.entry_key.length),'REPORT_ENTRY_KEY','У строки расчёта отсутствует ключ',500);
   const result=await this.tx.query(`INSERT INTO ${this.table}(category,entry_key,sort_group,payload) SELECT category,entry_key,sort_group,payload FROM jsonb_to_recordset($1::jsonb) AS x(category text,entry_key text,sort_group integer,payload jsonb)${category==='issue'?' ON CONFLICT(category,entry_key) DO NOTHING RETURNING payload':''}`,[JSON.stringify(batch)]);
   inserted+=result.rowCount;if(category==='issue')sample.push(...result.rows.slice(0,Math.max(0,500-sample.length)).map(row=>row.payload));
  }
  if(category==='entry')this.count+=inserted;else this.traceCount+=inserted;
  return{count:inserted,sample};
 }
 async *batches(category='entry',pageSize=500){
  requireThat(Number.isInteger(pageSize)&&pageSize>0&&pageSize<=500,'INVALID_REPORT_PAGE','Размер пакета: 1–500',500);
  for(const group of [0,1]){
   let cursor='0';
   while(true){const rows=(await this.tx.query(`SELECT r.ordinal::text,r.payload,r.entry_key FROM ${this.table} r WHERE r.category=$1 AND r.sort_group=$2 AND r.ordinal>$3::bigint ORDER BY r.ordinal LIMIT $4::integer`,[category,group,cursor,pageSize])).rows;
    if(rows.length)yield rows.map(row=>row.payload);
    if(rows.length<pageSize)break;cursor=rows.at(-1).ordinal;
   }
  }
 }
 async *scan(category='entry'){for await(const batch of this.batches(category))yield*batch;}
 async rememberBatch(pairs){await this.tx.query(`UPDATE ${this.table} r SET record_id=x.id FROM jsonb_to_recordset($1::jsonb) AS x(key text,id text) WHERE r.category='entry' AND r.entry_key=x.key`,[JSON.stringify(pairs)]);}
 async originals(keys){const rows=(await this.tx.query(`SELECT entry_key,record_id FROM ${this.table} WHERE category='entry' AND entry_key=ANY($1::text[])`,[keys])).rows;return new Map(rows.map(row=>[row.entry_key,row.record_id]));}
 async remember(key,id){await this.tx.query(`UPDATE ${this.table} SET record_id=$1 WHERE category='entry' AND entry_key=$2`,[id,key]);}
 async original(key){return(await this.tx.query(`SELECT record_id FROM ${this.table} WHERE category='entry' AND entry_key=$1`,[key])).rows[0]?.record_id;}
 async grouped(dimension){
  requireThat(['client_id','channel_id','employee_id'].includes(dimension),'INVALID_REPORT_DIMENSION','Неизвестное измерение');
  const rows=(await this.tx.query(`SELECT COALESCE(payload->>'${dimension}','unassigned')||'/'||COALESCE(payload->>'branch_id','network') AS key,sum((payload->>'amount_minor')::numeric)::text AS amount FROM ${this.table} WHERE category='entry' GROUP BY 1`)).rows;
  return Object.fromEntries(rows.map(row=>[row.key,row.amount]));
 }
 async saveIssues(networkId,runId){
  await this.tx.query(`INSERT INTO epilaniya_report_trace(network_id,run_id,policy_id,source_entity,source_record_id,payload) SELECT $1::bigint,$2::bigint,0,'reconciliation/'||(payload->>'code')||'/'||(payload->>'entity'),(payload->>'id')::bigint,payload FROM ${this.table} WHERE category='issue'`,[networkId,runId]);
 }
 async saveTrace(networkId,runId){
  await this.tx.query(`INSERT INTO epilaniya_report_trace(network_id,run_id,policy_id,source_entity,source_record_id,payload) SELECT $1::bigint,$2::bigint,(payload->>'policy_id')::bigint,split_part(payload->>'fact',':',1),split_part(payload->>'fact',':',2)::bigint,payload FROM ${this.table} WHERE category='trace'`,[networkId,runId]);
 }
}

/** Bulk persistence for two immutable calculation output modules only. Field and
 * reference validation is the same as Transaction.create; references are fetched
 * once per batch. Domain workflows retain sole ownership of these writes. */
export async function insertReportRows(tx,handle,rows){
 requireThat(['accounting_entries','attribution_entries'].includes(handle),'INVALID_REPORT_OUTPUT','Этот модуль не является строками расчёта',500);
 if(!rows.length)return[];
 requireThat(rows.length<=500,'REPORT_BATCH_TOO_LARGE','Пакет расчёта больше 500 строк',500);
 const {decode,encode}=await import('../store.mjs');
 for(const row of rows)requireThat(!row.network_id||String(row.network_id)===tx.networkId,'NETWORK_FORBIDDEN','Строка расчёта относится к другой сети',403);
 const module=tx.module(handle),data=rows.map(row=>({...row,network_id:tx.networkId})),references=new Map();
 for(const field of module.definition.fields.filter(field=>field.reference)){
  const ids=references.get(field.reference)??new Set();for(const row of data)if(row[field.name]!=null)ids.add(String(row[field.name]));references.set(field.reference,ids);
 }
 const cache=new Map();
 for(const [reference,ids] of references){if(!ids.size)continue;const target=tx.module(reference);
  const result=await tx.query(`SELECT * FROM ${identifier(target.table)} WHERE rel_module=$1 AND rel_namespace=$2 AND deleted_at IS NULL AND id=ANY($3::bigint[])${reference==='networks'?'':` AND "values"->'network_id'->>0=$4`}`,[target.moduleID,tx.registry.namespaceID,[...ids],...(reference==='networks'?[]:[tx.networkId])]);
  for(const raw of result.rows){const row=decode(reference,raw);cache.set(`${reference}/${row.recordID}`,row);}
 }
 const validator=Object.create(tx);validator.get=async(reference,id)=>{const row=cache.get(`${reference}/${id}`);requireThat(row,'NOT_FOUND','Основание строки расчёта не найдено',404,{module:reference,id});return row;};
 for(const row of data)await validator.validate(handle,row,{system:true});
 const ids=(await tx.query("SELECT nextval('epilaniya_record_id_seq')::text AS id FROM generate_series(1,$1::integer)",[data.length])).rows;
 const payload=data.map((row,index)=>({id:ids[index].id,values:encode(handle,row),meta:{epilaniyaBranchIds:row.branch_id?[String(row.branch_id)]:[]}}));
 const inserted=await tx.query(`INSERT INTO ${identifier(module.table)}(id,rel_module,rel_namespace,revision,meta,owned_by,created_at,created_by,"values") SELECT x.id,$1::bigint,$2::bigint,1,x.meta,$3::bigint,now(),$3::bigint,x."values" FROM jsonb_to_recordset($4::jsonb) AS x(id bigint,"values" jsonb,meta jsonb) RETURNING *`,[module.moduleID,tx.registry.namespaceID,tx.actorId,JSON.stringify(payload)]);
 const byId=new Map(inserted.rows.map(raw=>{const row=decode(handle,raw);return[row.recordID,row];}));return ids.map(({id})=>byId.get(id));
}
