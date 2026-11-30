import {requireFinanceOverview} from './finance-visibility.mjs';
import {buildReadSource} from '../read-query.mjs';
import {requireBranch,filterRecords} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';
import {decode,identifier} from '../store.mjs';

const value=(a,f)=>`${a}."values"->'${f}'->>0`;
const json=(a,f)=>`CASE WHEN jsonb_typeof(${a}."values"->'${f}'->0)='string' THEN CASE WHEN pg_input_is_valid(${value(a,f)},'jsonb') THEN (${value(a,f)})::jsonb END ELSE ${a}."values"->'${f}'->0 END`;
const query={ids:null,filters:[],ranges:[],q:''};
const validId=x=>typeof x==='string'&&/^[1-9][0-9]*$/.test(x);
const incomplete=()=>requireThat(false,'ACCOUNTING_REPORT_INCOMPLETE','Не удалось подтвердить полноту управленческого отчёта',409);

// Caller supplies a repeatable-read transaction; every result is derived from one snapshot.
export async function readFinanceAccounting(tx,actor,{branchId=null,runId=null,asOf=new Date().toISOString()}={}){
 requireFinanceOverview(actor);
 requireThat(actor.networkId===tx.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);
 if(branchId!==null){branchId=String(branchId);requireThat(validId(branchId),'INVALID_BRANCH','Неверный филиал',422);requireBranch(actor,branchId);const branch=await tx.get('branches',branchId);requireThat(branch.network_id===actor.networkId,'NETWORK_FORBIDDEN','Нет доступа к сети',403);requireThat(filterRecords(actor,'branches',[branch]).length===1,'BRANCH_FORBIDDEN','Нет доступа к филиалу',403);}
 if(runId!==null){runId=String(runId);requireThat(validId(runId),'INVALID_ID','Неверный идентификатор',422);}
 const runsSource=buildReadSource(tx,actor,'calculation_runs',query);
 // Also check entry permission before revealing a list of financial runs.
 const entrySource=buildReadSource(tx,actor,'accounting_entries',query);
 const module=tx.module('calculation_runs'),args=[...runsSource.args,String(module.moduleID),String(tx.registry.namespaceID),actor.networkId];
 const [m,n,net]=[args.length-2,args.length-1,args.length].map(i=>`$${i}`);
 const scope=json('r','scope_json'),otherScope=json('s','scope_json');
 const sql=`WITH visible_runs AS (${runsSource.sql})
 SELECT r.*, EXISTS (SELECT 1 FROM ${identifier(module.table)} s
 WHERE s.rel_module=${m} AND s.rel_namespace=${n} AND s.deleted_at IS NULL AND ${value('s','network_id')}=${net}
 AND ${value('s','kind')}='accounting' AND ${value('s','state')}='succeeded' AND NULLIF(${value('s','activated_at')},'') IS NOT NULL
 AND ${value('s','period_from')}=${value('r','period_from')} AND ${value('s','period_to')}=${value('r','period_to')}
 AND (${otherScope})->>'series'=(${scope})->>'series' AND ${value('s','supersedes_id')}=r.id::text) AS superseded
 FROM visible_runs r WHERE ${value('r','kind')}='accounting' AND ${value('r','state')}='succeeded' AND NULLIF(${value('r','activated_at')},'') IS NOT NULL`;
 const records=(await tx.query(sql,args)).rows.filter(row=>!row.superseded).map(row=>decode('calculation_runs',row));
 const candidates=[];
 for(const run of filterRecords(actor,'calculation_runs',records)){
  const scope=run.scope_json,ids=scope?.branchIds,policies=run.policy_versions_json;
  if(!scope||typeof scope!=='object'||Array.isArray(scope)||typeof scope.series!=='string'||!scope.series||!(ids===null||Array.isArray(ids)&&ids.length>0&&ids.every(validId)&&new Set(ids).size===ids.length)||!/^\d{4}-\d{2}-\d{2}$/.test(run.period_from??'')||!/^\d{4}-\d{2}-\d{2}$/.test(run.period_to??'')||!policies||typeof policies!=='object'||Array.isArray(policies))continue;
  const keys=Object.keys(policies);if(keys.length!==1||!validId(keys[0]))continue;
  if(branchId!==null&&ids!==null&&!ids.includes(branchId))continue;
  candidates.push({run,view:{recordID:run.recordID,period_from:run.period_from,period_to:run.period_to,accountingPolicyId:keys[0],branchIds:ids}});
 }
 // Duplicate live heads in one series are ambiguous even if individually visible.
 const seen=new Set();for(const {run} of candidates){const key=`${run.period_from}/${run.period_to}/${run.scope_json.series}`;if(seen.has(key))incomplete();seen.add(key);}
 const response={networkId:actor.networkId,branchId,asOf,runs:candidates.map(x=>x.view),selectedRunId:null,report:null};
 if(runId===null)return response;
 const selected=candidates.find(x=>x.run.recordID===runId);if(!selected)incomplete();
 const summary=selected.run.result_summary_json;
 if(!summary||typeof summary!=='object'||summary.coverageCount!==0||(summary.coverageIssues!==undefined&&(!Array.isArray(summary.coverageIssues)||summary.coverageIssues.length!==0))||summary.coverageIssuesTruncated===true||!Number.isSafeInteger(summary.entry_count)||summary.entry_count<0)incomplete();
 const entries=tx.module('accounting_entries'),entryArgs=[...entrySource.args,String(entries.moduleID),String(tx.registry.namespaceID),actor.networkId,runId,branchId];
 const [em,en,network,run,branch]=[entryArgs.length-4,entryArgs.length-3,entryArgs.length-2,entryArgs.length-1,entryArgs.length].map(i=>`$${i}`);
 const k=value('e','kind'),source=value('e','source_entity'),amount=value('e','amount_minor'),originalKind=value('o','kind'),originalSource=value('o','source_entity');
 const sourceRevenue=`('sale_items','service_deliveries','payment_allocations','product_movements','certificate_recognition')`;
 const sourceReverse=`('refund_items','service_deliveries','payment_allocations','product_movements','certificate_recognition','money_movements','expenses')`;
 const valid=`(${amount} ~ '^-?[0-9]+$' AND ${value('e','accounting_policy_id')}=${`'${selected.view.accountingPolicyId}'`} AND NULLIF(${value('e','source_record_id')},'') IS NOT NULL AND ((${k}='revenue' AND ${source} IN ${sourceRevenue}) OR (${k}='expense' AND ${source} IN ('expenses','money_movements')) OR (${k}='reversal' AND ${source} IN ${sourceReverse} AND o.id IS NOT NULL AND ${originalKind} IN ('revenue','expense') AND ${value('o','accounting_policy_id')}=${value('e','accounting_policy_id')})))`;
 const expense=`(${k}='expense' OR (${k}='reversal' AND (${originalKind}='expense' OR ${originalSource}='expenses'))) `;
 const runEntries=`raw.rel_module=${em} AND raw.rel_namespace=${en} AND raw.deleted_at IS NULL AND ${value('raw','network_id')}=${network} AND ${value('raw','calculation_run_id')}=${run}`;
 const aggregate=`WITH visible AS NOT MATERIALIZED (${entrySource.sql}), selected AS (
 SELECT e.*,o.id AS original_id,${valid} AS valid,${expense} AS expense FROM visible e LEFT JOIN visible o ON o.id::text=${value('e','reverses_id')}
 WHERE ${value('e','calculation_run_id')}=${run} AND (${branch}::text IS NULL OR ${value('e','branch_id')}=${branch}))
 SELECT (SELECT count(*)::text FROM ${identifier(entries.table)} raw WHERE ${runEntries}) AS run_count,
 (SELECT count(*)::text FROM ${identifier(entries.table)} raw WHERE ${runEntries} AND (${branch}::text IS NULL OR ${value('raw','branch_id')}=${branch})) AS full_count,
 count(*)::text AS visible_count, count(*) FILTER (WHERE valid IS NOT TRUE)::text AS invalid_count,
 COALESCE(sum(CASE WHEN valid AND NOT expense THEN (${value('selected','amount_minor')})::numeric ELSE 0 END),0)::text AS revenue_minor,
 COALESCE(sum(CASE WHEN valid AND expense THEN (${value('selected','amount_minor')})::numeric ELSE 0 END),0)::text AS expenses_minor FROM selected`;
 const row=(await tx.query(aggregate,entryArgs)).rows[0];
 if(!row||row.run_count!==String(summary.entry_count)||!/^\d+$/.test(row.full_count)||row.full_count!==row.visible_count||row.invalid_count!=='0'||!/^\-?\d+$/.test(row.revenue_minor)||!/^\-?\d+$/.test(row.expenses_minor))incomplete();
 const count=Number(row.full_count);if(!Number.isSafeInteger(count))incomplete();
 if(branchId===null){const totals=summary.totals;if(!totals||typeof totals.revenue_minor!=='string'||typeof totals.expense_minor!=='string'||totals.revenue_minor!==row.revenue_minor||totals.expense_minor!==row.expenses_minor)incomplete();}
 return {...response,selectedRunId:runId,report:{revenue_minor:row.revenue_minor,expenses_minor:row.expenses_minor,result_minor:(BigInt(row.revenue_minor)-BigInt(row.expenses_minor)).toString(),entry_count:count,complete:true}};
}
