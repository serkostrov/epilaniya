import {identifier} from '../store.mjs';

/** All monetary sums/counts stay in PostgreSQL NUMERIC. Only grouped totals and
 * a bounded sample of source links cross the API; source rows stay authoritative. */
export async function aggregateAnalytics(tx,{period:p,branches,runId,policyId,policy,metric}){
 const split=metric.dimensions_json.includes('branch'),args=[tx.networkId,p.start,p.end,String(runId),String(policyId),String(policy.unknown_treatment_json.channel_id)];
 const parameter=value=>{args.push(value);return'$'+args.length;};
 const scope=(handle,alias)=>{const m=tx.module(handle);return `${alias}.rel_module=${BigInt(m.moduleID)} AND ${alias}.rel_namespace=${BigInt(tx.registry.namespaceID)} AND ${alias}.deleted_at IS NULL AND ${alias}."values"->'network_id'->>0=$1`+(branches?` AND ${alias}."values"->'branch_id'->>0=ANY(${parameter(branches)}::text[])`:'');};
 const v=(field,alias='r')=>`${alias}."values"->'${field}'->>0`;
 const branch=()=>split?v('branch_id'):`NULL::text`;
 const time=field=>`(${v(field)})::timestamptz >=$2::timestamptz AND (${v(field)})::timestamptz <$3::timestamptz`;
 const table=handle=>identifier(tx.module(handle).table);
 const efilter=metric.required_data_json.expense_category_ids?` AND ${v('category_id')}=ANY(${parameter(metric.required_data_json.expense_category_ids)}::text[])`:'';
 const states=tx.module('lifecycle_states');
 const source=`
 SELECT 'fact'::text category,r.id,${v('channel_id')} channel_id,${branch()} branch_id,(${v('amount_minor')})::numeric amount,0::numeric expense,${v('client_id')} client_id,CASE WHEN ${v('source_entity')}='sales' THEN ${v('source_record_id')} END sale_id,CASE WHEN ${v('source_entity')}='sales' AND ${v('is_repeat_sale')} IN ('true','1') THEN ${v('source_record_id')} END repeat_id,${v('source_entity')} source_entity,${v('source_record_id')} source_id,r.revision,r."values" payload
 FROM ${table('attribution_entries')} r WHERE ${scope('attribution_entries','r')} AND ${v('calculation_run_id')}=$4 AND ${v('policy_id')}=$5
 UNION ALL
 SELECT 'expense',r.id,COALESCE(${v('channel_id')},$6),${branch()},0,(${v('amount_minor')})::numeric,NULL,NULL,NULL,'expenses',r.id::text,r.revision,r."values"
 FROM ${table('expenses')} r WHERE ${scope('expenses','r')} AND ${v('state')}='posted' AND ${time('incurred_at')}${efilter}
 UNION ALL
 SELECT 'lead',r.id,COALESCE(${v('source_id')},$6),${branch()},0,0,NULL,NULL,NULL,'leads',r.id::text,r.revision,r."values"
 FROM ${table('leads')} r WHERE ${scope('leads','r')} AND r.created_at >=$2::timestamptz AND r.created_at <$3::timestamptz
 UNION ALL
 SELECT 'visit',r.id,COALESCE(${v('source_id')},$6),${branch()},0,0,NULL,NULL,NULL,'visits',r.id::text,r.revision,r."values"
 FROM ${table('visits')} r WHERE ${scope('visits','r')} AND ${time('starts_at')} AND EXISTS(SELECT 1 FROM ${table('lifecycle_states')} state WHERE state.rel_module=${BigInt(states.moduleID)} AND state.rel_namespace=${BigInt(tx.registry.namespaceID)} AND state.deleted_at IS NULL AND ${v('network_id','state')}=$1 AND state.id::text=${v('state_id')} AND ${v('entity_kind','state')}='visit' AND ${v('counts_as_attended','state')} IN ('true','1'))`;
 // A temporary snapshot is reused for aggregates and incremental source hashing.
 tx.analyticsSourceSequence=(tx.analyticsSourceSequence??0)+1;
 const name=identifier('epilaniya_analytics_source_'+tx.analyticsSourceSequence);
 await tx.query(`CREATE TEMPORARY TABLE ${name} ON COMMIT DROP AS ${source}`,args);
 await tx.query(`CREATE INDEX ON ${name}(channel_id,branch_id,category,id)`);
 await tx.query(`CREATE INDEX ON ${name}(category,id)`);
 const result=(await tx.query(`WITH ranked AS (SELECT *,row_number() OVER(PARTITION BY channel_id,branch_id,category ORDER BY id) AS sample_row FROM ${name}) SELECT channel_id,branch_id,
 sum(amount)::text amount_minor,sum(expense)::text expenses_minor,count(DISTINCT client_id)::text clients,count(DISTINCT sale_id)::text sales_count,count(DISTINCT repeat_id)::text repeat_sales_count,
 count(*) FILTER(WHERE category='lead')::text leads,count(*) FILTER(WHERE category='visit')::text attended,
 count(*) FILTER(WHERE category='fact')::text fact_count,count(*) FILTER(WHERE category='expense')::text expense_count,
 COALESCE(jsonb_agg(jsonb_build_object('entity',source_entity,'id',source_id) ORDER BY id) FILTER(WHERE category='fact' AND sample_row<=100),'[]'::jsonb) facts,
 COALESCE(jsonb_agg(id::text ORDER BY id) FILTER(WHERE category='expense' AND sample_row<=100),'[]'::jsonb) expense_ids,
 COALESCE(jsonb_agg(id::text ORDER BY id) FILTER(WHERE category='lead' AND sample_row<=100),'[]'::jsonb) lead_ids,
 COALESCE(jsonb_agg(id::text ORDER BY id) FILTER(WHERE category='visit' AND sample_row<=100),'[]'::jsonb) visit_ids
 FROM ranked GROUP BY channel_id,branch_id ORDER BY channel_id,branch_id NULLS FIRST`)).rows;
 // Hash the complete contributing source snapshot in batches, never a truncated
 // source sample. Row IDs plus full JSON preserve policy-preview provenance.
 const {createHash}=await import('node:crypto');const hash=createHash('sha256');
 for(const category of ['expense','fact','lead','visit']){let cursor='0';while(true){const batch=(await tx.query(`SELECT r.id::text,r.revision::text,r.payload FROM ${name} r WHERE r.category=$1 AND r.id>$2::bigint ORDER BY r.id LIMIT 500`,[category,cursor])).rows;for(const row of batch)hash.update(JSON.stringify([category,row])+'\n');if(batch.length<500)break;cursor=batch.at(-1).id;}}
 return{groups:result,source:{format:'sql-analytics-v1',sha256:hash.digest('hex')}};
}
