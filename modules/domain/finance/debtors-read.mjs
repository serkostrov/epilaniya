import {buildReadSource} from '../read-query.mjs';
import {requireBranch} from '../access/auth.mjs';
import {requireFinanceOverview} from './finance-visibility.mjs';
import {requireThat} from '../errors.mjs';

const sourceFor=(tx,actor,handle,filters=[])=>buildReadSource(tx,actor,handle,{ids:null,filters,ranges:[],q:''});
const offsetParameters=(sql,offset)=>sql.replace(/\$(\d+)\b/g,(_,index)=>`$${Number(index)+offset}`);
const numericId=value=>{
 const id=String(value??'');
 requireThat(/^\d{1,20}$/.test(id)&&BigInt(id)<=9223372036854775807n,'INVALID_ID','Неверный идентификатор',422);
 return BigInt(id).toString();
};
const amount=value=>{
 let text=String(value??'0');
 requireThat(/^-?\d+(?:\.0+)?$/.test(text),'INVALID_MONEY','Некорректный остаток обязательства',409);
 text=text.replace(/\.0+$/,'');
 return BigInt(text);
};
const pagination=(value,fallback,name,max=Number.MAX_SAFE_INTEGER)=>{
 if(value===undefined||value===null)return fallback;
 requireThat(Number.isSafeInteger(value)&&value>=0&&value<=max&&(name!=='limit'||value>0),'INVALID_PAGINATION','Неверные параметры страницы',422,{field:name});
 return value;
};

/**
 * Read current positive receivables aggregated by client, origin branch and
 * sale source. Period filters are intentionally absent: receivables.outstanding_minor
 * is the present balance, and historical balances require replaying dated
 * allocations and refunds.
 */
export async function readDebtors(tx,actor,{clientId=null,branchId=null,sourceId=null,asOf=new Date().toISOString(),limit=100,offset=0}={}){
 if(clientId===null)requireFinanceOverview(actor);
 requireThat(typeof asOf==='string'&&Number.isFinite(Date.parse(asOf)),'INVALID_AS_OF','Укажите дату расчёта просрочки',422);
 asOf=new Date(asOf).toISOString();
 limit=pagination(limit,100,'limit',500);offset=pagination(offset,0,'offset');

 const receivableFilters=[];
 if(clientId!==null){clientId=numericId(clientId);receivableFilters.push({field:'client_id',value:clientId});}
 if(branchId!==null){branchId=numericId(branchId);requireBranch(actor,branchId);receivableFilters.push({field:'origin_branch_id',value:branchId});}
 if(sourceId!==null)sourceId=numericId(sourceId);

 const due=sourceFor(tx,actor,'receivables',receivableFilters);
 const clients=sourceFor(tx,actor,'clients');
 const items=sourceFor(tx,actor,'sale_items');
 const sales=sourceFor(tx,actor,'sales',sourceId===null?[]:[{field:'source_id',value:sourceId}]);
 const visits=sourceFor(tx,actor,'visits');
 const states=sourceFor(tx,actor,'lifecycle_states');
 const sources=[due,clients,items,sales,visits,states];
 const ranges=[];let parameterOffset=0;
 for(const source of sources){
  ranges.push({sql:offsetParameters(source.sql,parameterOffset),args:source.args});
  parameterOffset+=source.args.length;
 }
 const [dueScoped,clientsScoped,itemsScoped,salesScoped,visitsScoped,statesScoped]=ranges;
 const args=ranges.flatMap(source=>source.args);
 args.push(asOf);
 const asOfParam=`$${args.length}`;
 args.push(limit,offset);
 const limitParam=`$${args.length-1}`,offsetParam=`$${args.length}`;
 const sql=`WITH
 receivables AS NOT MATERIALIZED (${dueScoped.sql}),
 clients AS NOT MATERIALIZED (${clientsScoped.sql}),
 sale_items AS NOT MATERIALIZED (${itemsScoped.sql}),
 sales AS NOT MATERIALIZED (${salesScoped.sql}),
 visits AS NOT MATERIALIZED (${visitsScoped.sql}),
 lifecycle_states AS NOT MATERIALIZED (${statesScoped.sql}),
 last_visits AS (
   SELECT v."values"->'client_id'->>0 AS client_id,
     v."values"->'branch_id'->>0 AS branch_id,
     MAX((v."values"->'starts_at'->>0)::timestamptz) AS last_visit_at
   FROM visits v
   JOIN lifecycle_states state ON state.id=CASE
     WHEN v."values"->'state_id'->>0 ~ '^[0-9]+$'
     THEN (v."values"->'state_id'->>0)::numeric END
   WHERE state."values"->'entity_kind'->>0='visit'
     AND state."values"->'counts_as_attended'->>0 IN ('true','1')
   GROUP BY v."values"->'client_id'->>0,v."values"->'branch_id'->>0
 ),
 grouped AS (
 SELECT
   r."values"->'client_id'->>0 AS client_id,
   c."values"->'full_name'->>0 AS client_name,
   r."values"->'origin_branch_id'->>0 AS branch_id,
   s."values"->'source_id'->>0 AS source_id,
   COUNT(*)::text AS obligations_count,
   SUM((r."values"->'outstanding_minor'->>0)::numeric)::text AS outstanding_minor,
   SUM(CASE WHEN (r."values"->'due_at'->>0)::timestamptz < ${asOfParam}::timestamptz
     THEN (r."values"->'outstanding_minor'->>0)::numeric ELSE 0 END)::text AS overdue_minor,
   MAX(last_visit.last_visit_at)::text AS last_visit_at
 FROM receivables r
 LEFT JOIN clients c ON c.id=CASE WHEN r."values"->'client_id'->>0 ~ '^[0-9]+$'
   THEN (r."values"->'client_id'->>0)::numeric END
 LEFT JOIN sale_items si ON si.id=CASE WHEN r."values"->'sale_item_id'->>0 ~ '^[0-9]+$'
   THEN (r."values"->'sale_item_id'->>0)::numeric END
 LEFT JOIN sales s ON s.id=CASE WHEN si."values"->'sale_id'->>0 ~ '^[0-9]+$'
   THEN (si."values"->'sale_id'->>0)::numeric END
 LEFT JOIN last_visits last_visit ON last_visit.client_id=r."values"->'client_id'->>0
   AND last_visit.branch_id=r."values"->'origin_branch_id'->>0
 WHERE COALESCE((r."values"->'outstanding_minor'->>0)::numeric,0)>0${sourceId===null?'':' AND s.id IS NOT NULL'}
 GROUP BY r."values"->'client_id'->>0,c."values"->'full_name'->>0,r."values"->'origin_branch_id'->>0,s."values"->'source_id'->>0
 )
 ,source_totals AS (
   SELECT source_id,
     SUM(outstanding_minor::numeric)::text AS outstanding_minor,
     SUM(overdue_minor::numeric)::text AS overdue_minor
   FROM grouped GROUP BY source_id
 ),source_totals_json AS (
   SELECT COALESCE(jsonb_agg(jsonb_build_object(
     'source_id',source_id,'outstanding_minor',outstanding_minor,'overdue_minor',overdue_minor
   ) ORDER BY source_id NULLS FIRST),'[]'::jsonb) AS source_totals FROM source_totals
 )
 SELECT totals.total,totals.total_outstanding_minor,totals.total_overdue_minor,
   source_totals_json.source_totals,page.*
 FROM (SELECT COUNT(*)::text AS total,
   COALESCE(SUM(outstanding_minor::numeric),0)::text AS total_outstanding_minor,
   COALESCE(SUM(overdue_minor::numeric),0)::text AS total_overdue_minor FROM grouped) totals
 CROSS JOIN source_totals_json
 LEFT JOIN LATERAL (
   SELECT * FROM grouped
   ORDER BY outstanding_minor::numeric DESC,client_id,branch_id,source_id NULLS FIRST
   LIMIT ${limitParam} OFFSET ${offsetParam}
 ) page ON TRUE
 ORDER BY page.outstanding_minor::numeric DESC NULLS LAST,page.client_id,page.branch_id,page.source_id NULLS FIRST`;
 const resultRows=(await tx.query(sql,args)).rows;
 const total=Number(resultRows[0]?.total??'0');
 requireThat(Number.isSafeInteger(total),'RESULT_TOO_LARGE','Уточните фильтры выборки',422);
 const outstandingTotal=amount(resultRows[0]?.total_outstanding_minor);
 const overdueTotal=amount(resultRows[0]?.total_overdue_minor);
 const rawSourceTotals=resultRows[0]?.source_totals??[];
 requireThat(Array.isArray(rawSourceTotals),'INVALID_DEBT_SOURCE_TOTALS','Некорректный разрез долгов',409);
 const sourceTotals=rawSourceTotals.map(row=>({
  sourceId:row.source_id===null?null:String(row.source_id),
  outstandingMinor:amount(row.outstanding_minor).toString(),
  overdueMinor:amount(row.overdue_minor).toString(),
 }));
 requireThat(outstandingTotal>=0n&&overdueTotal>=0n&&overdueTotal<=outstandingTotal&&
  sourceTotals.every(row=>BigInt(row.outstandingMinor)>=0n&&BigInt(row.overdueMinor)>=0n&&BigInt(row.overdueMinor)<=BigInt(row.outstandingMinor)),
 'INVALID_RECEIVABLE_BALANCE','Некорректный остаток долга',409);
 requireThat(sourceTotals.reduce((sum,row)=>sum+BigInt(row.outstandingMinor),0n)===outstandingTotal&&
  sourceTotals.reduce((sum,row)=>sum+BigInt(row.overdueMinor),0n)===overdueTotal,
 'DEBT_SOURCE_TOTAL_MISMATCH','Итоги долгов по источникам не сходятся',409);
 const rows=resultRows.filter(row=>row.client_id!==null&&row.client_id!==undefined);
 return{
  networkId:String(actor.networkId),
  clientId:clientId===null?null:String(clientId),
  branchId:branchId===null?null:String(branchId),
  sourceId:sourceId===null?null:String(sourceId),
  asOf,
  total,offset,limit,
  outstandingMinor:outstandingTotal.toString(),overdueMinor:overdueTotal.toString(),sourceTotals,
  periodFilterSupported:false,
  debtors:rows.map(row=>{
   const outstanding=amount(row.outstanding_minor),overdue=amount(row.overdue_minor);
   requireThat(outstanding>=0n&&overdue>=0n&&overdue<=outstanding,'INVALID_RECEIVABLE_BALANCE','Некорректный остаток долга',409);
   requireThat(/^\d+$/.test(String(row.client_id))&&/^\d+$/.test(String(row.branch_id)),'DEBT_SOURCE_MISSING','Не найден клиент или филиал долга',409);
   return{
    clientId:String(row.client_id),clientName:row.client_name,branchId:String(row.branch_id),
    sourceId:row.source_id===null?null:String(row.source_id),obligationsCount:String(row.obligations_count),
    outstandingMinor:outstanding.toString(),overdueMinor:overdue.toString(),lastVisitAt:row.last_visit_at??null,
   };
  }),
 };
}
