import {requireFinanceOverview} from './finance-visibility.mjs';
import {buildReadSource} from '../read-query.mjs';
import {requireBranch} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';

const amount=(alias,field)=>`COALESCE((${alias}."values"->'${field}'->>0)::numeric,0)`;

function totals(rows){
 const result={sold_minor:0n,allocated_minor:0n,certificate_covered_minor:0n,bonus_covered_minor:0n,outstanding_minor:0n,overdue_minor:0n};
 for(const row of rows){
  for(const key of Object.keys(result))result[key]+=BigInt(row[key]??0);
 }
 requireThat(result.sold_minor===result.allocated_minor+result.certificate_covered_minor+result.bonus_covered_minor+result.outstanding_minor,'FINANCE_BALANCE_MISMATCH','Сводка обязательств не сходится',409);
 return Object.fromEntries(Object.entries(result).map(([key,value])=>[key,value.toString()]));
}

export async function readFinanceSummary(tx,actor,{branchId=null,asOf=new Date().toISOString()}={}){
 requireFinanceOverview(actor);
 if(branchId!==null){
  requireThat(/^\d+$/.test(String(branchId)),'INVALID_BRANCH','Неверный филиал',422);
  requireBranch(actor,String(branchId));
  await tx.get('branches',String(branchId));
 }
 const query={ids:null,filters:branchId===null?[]:[{field:'origin_branch_id',value:String(branchId)}],ranges:[],q:''};
 // The same SQL source as GET /v1/records/receivables applies live module,
 // network, branch and native metadata access before aggregation.
 const source=buildReadSource(tx,actor,'receivables',query);
 const args=[...source.args,asOf];
 const sql=`WITH visible AS NOT MATERIALIZED (${source.sql})
 SELECT r."values"->'origin_branch_id'->>0 AS branch_id,
   SUM(${amount('r','amount_minor')}-${amount('r','cancelled_minor')})::text AS sold_minor,
   SUM(${amount('r','allocated_minor')})::text AS allocated_minor,
   SUM(${amount('r','certificate_covered_minor')})::text AS certificate_covered_minor,
   SUM(${amount('r','bonus_covered_minor')})::text AS bonus_covered_minor,
   SUM(${amount('r','outstanding_minor')})::text AS outstanding_minor,
   SUM(CASE WHEN (r."values"->'due_at'->>0)::timestamptz < $${args.length}::timestamptz
     THEN ${amount('r','outstanding_minor')} ELSE 0 END)::text AS overdue_minor
 FROM visible r GROUP BY branch_id ORDER BY branch_id`;
 const rows=(await tx.query(sql,args)).rows;
 const branches=rows.map(row=>({branchId:row.branch_id,...totals([row])}));
 requireThat(branches.every(row=>/^\d+$/.test(row.branchId)),'FINANCE_BRANCH_MISSING','Обязательство без филиала',409);
 return{networkId:actor.networkId,branchId:branchId===null?null:String(branchId),asOf,...totals(rows),branches};
}
